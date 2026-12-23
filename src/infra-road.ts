import type {EventInput} from '@atlas-earth-signal/earth-signal-core';
import {
  assertPublicHttpUrl,
  fetchText,
  parseJson,
  SourceFormatError,
} from './adapter.ts';
import type {RawPayload, SourceAdapter} from './adapter.ts';
import {
  arr,
  capText,
  decodeHtmlEntities,
  jstIsoOrNull,
  latitudeOrNull,
  longitudeOrNull,
  mapLimitSettled,
  obj,
  PREFECTURE_NAMES,
  strOr,
  xmlTagText,
} from './shared.ts';

/**
 * 💡 道路アダプタ（JARTIC xROAD 観測、MLIT 通行止め＋NEXCO RSS）。
 */

/*
 * 💡 xroad: JARTIC 交通量（観測のみ、イベントなし）
 */

const XROAD_WFS_URL = 'https://api.jartic-open-traffic.org/geoserver';

/**
 * 🕐 JARTIC 時刻コード（YYYYMMDDHHMM、JST、5分刻み、遅延調整済み）。
 */
export function xroadLatestTimeCode(now: Date, lagMinutes = 30): number {
  const lag = Number.isFinite(lagMinutes)
    ? Math.min(1440, Math.max(0, lagMinutes))
    : 30;
  const jst = new Date(now.getTime() + (9 * 60 - lag) * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return parseInt(
    `${jst.getUTCFullYear()}${p(jst.getUTCMonth() + 1)}${p(jst.getUTCDate())}` +
      `${p(jst.getUTCHours())}${p(Math.floor(jst.getUTCMinutes() / 5) * 5)}`,
    10,
  );
}

function xroadMeasureUrl(timeCode: number, roadType = '3'): string {
  if (!/^\d{1,2}$/.test(roadType)) roadType = '3';
  if (!Number.isInteger(timeCode) || timeCode <= 0) {
    throw new SourceFormatError('交通量 WFS の時刻コードが不正です');
  }
  const params = new URLSearchParams([
    ['service', 'WFS'],
    ['version', '2.0.0'],
    ['request', 'GetFeature'],
    ['typeNames', 't_travospublic_measure_5m'],
    ['srsName', 'EPSG:4326'],
    ['outputFormat', 'application/json'],
    ['exceptions', 'application/json'],
    ['cql_filter', `道路種別='${roadType}' AND 時間コード=${timeCode}`],
  ]);
  return `${XROAD_WFS_URL}?${params.toString()}`;
}

/**
 * 🕐 WFS 経由の JARTIC 公開交通量。設計上イベントは生成しない。
 * 異常検出には未実装の通常交通ベースラインが必要である。
 * fetch＋形式検証のみ（成功したポーリングは経路が生きていることを
 * 意味する）。parse は [] を返す。
 */
export const xroadAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'xroad',
  pollIntervalSec: 600,
  requiresCredential: false,
  // 💡 全国 GeoJSON は大きいため、この経路だけ上限を広げる。
  fetch: ctx =>
    fetchText(ctx, xroadMeasureUrl(xroadLatestTimeCode(ctx.now)), {}, 30_000, {
      maxBytes: 64 * 1024 * 1024,
    }),
  parse(raw) {
    const data = obj(parseJson(raw));
    if (!Array.isArray(data.features)) {
      throw new SourceFormatError(
        '交通量 WFS の応答に features 配列がありません',
      );
    }
    let valid = 0;
    for (const f of data.features.slice(0, 100_000)) {
      const feature = obj(f);
      const props = obj(feature.properties);
      const geom = obj(feature.geometry);
      const coords = geom.coordinates;
      const code = props['常時観測点コード'];
      if (
        (typeof code === 'string' || typeof code === 'number') &&
        Array.isArray(coords) &&
        longitudeOrNull(typeof coords[0] === 'number' ? coords[0] : null) !==
          null &&
        latitudeOrNull(typeof coords[1] === 'number' ? coords[1] : null) !==
          null
      ) {
        valid++;
      }
    }
    if (valid === 0) {
      throw new SourceFormatError(
        '交通量 WFS の応答に有効な観測点がありません',
      );
    }
    // 💡 観測のみ。ベースライン異常検出が存在するまでイベントなし
    return [];
  },
});

/*
 * 💡 mlit-road: MLIT 道路通行止め＋NEXCO 東日本 RSS
 */

const MLIT_ROAD_BASE = 'https://www.road-info-prvs.mlit.go.jp/roadinfo/pc';
const MLIT_REGIONS: Array<[string, string]> = [
  ['81', '北海道地方'],
  ['82', '東北地方'],
  ['83', '関東甲信地方'],
  ['84', '北陸地方'],
  ['85', '中部地方'],
  ['86', '近畿地方'],
  ['87', '中国地方'],
  ['88', '四国地方'],
  ['89', '九州地方'],
  ['90', '沖縄地方'],
];
const NEXCO_RSS_URL = 'https://www.driveplaza.com/cms/news/traffic.xml';

const MLIT_TBODY_RE =
  /<tbody id="(kousoku|kokudo|todofuken)Table(Toki)?(\d{2})">([\s\S]*?)<\/tbody>/g;
const MLIT_TR_RE =
  /<tr class="(roadClosed|other|noRoadClosed)[^"]*">[\s\S]*?<\/tr>/g;
const MLIT_STRFULL_RE =
  /<span[^>]*class="[^"]*strFull[^"]*"[^>]*>([\s\S]*?)<\/span>/;

function mlitCellTexts(rowHtml: string, cellClass: string): string[] {
  const out: string[] = [];
  const re = new RegExp(
    `<td[^>]*class="[^"]*${cellClass}[^"]*"[^>]*>([\\s\\S]*?)</td>`,
    'g',
  );
  for (const m of rowHtml.matchAll(re)) {
    const full = m[1]!.match(MLIT_STRFULL_RE);
    const text = full ? full[1]! : m[1]!;
    out.push(
      decodeHtmlEntities(text.replace(/<[^>]*>/g, ''))
        .replace(/\s+/g, ' ')
        .trim(),
    );
  }
  return out;
}

function mlitCellText(rowHtml: string, cellClass: string): string | null {
  return mlitCellTexts(rowHtml, cellClass)[0] ?? null;
}

// 🚗 一覧表の見出しは「路線名・通行止箇所・規制開始日時・
// 規制解除予定日時・規制延長・規制原因」。smt_ud1 は規制種別
// （通行止／車線規制／片側規制／その他規制の実測値のみ通す）、
// smt_ud5 は開始日・解除予定日、smt_ud6 は開始時刻・解除予定時刻、
// smt_ud7 は規制延長、smt_ud8 は規制原因である。方向（上り／下り等）
// と渋滞長・速度は一覧に無く、方向は詳細ページにのみあるため
// 詳細ページを一括取得しない方針のまま null とする（捏造しない）。
const MLIT_RESTRICTION_TYPES = new Set([
  '通行止',
  '車線規制',
  '片側規制',
  'その他規制',
]);

// 🛣️ tbody の種別と見出し（高速道路（国交省）／国道／都道府県道）の対応。
const MLIT_ROAD_CATEGORIES: Record<string, string> = {
  kousoku: '高速道路',
  kokudo: '国道',
  todofuken: '都道府県道',
};

/**
 * 🕐 一覧の日付（YYYY/MM/DD）と時刻（HH:MM）を JST の ISO 文字列へ。
 * 解除予定日が「--/--/--」（未定）の場合は日付として読めず null。
 */
function mlitDateTime(
  date: string | undefined,
  time: string | undefined,
): string | null {
  const dm = date?.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
  if (!dm) return null;
  const [hh, mm] =
    time && /^\d{2}:\d{2}$/.test(time) ? time.split(':') : ['00', '00'];
  return jstIsoOrNull(+dm[1]!, +dm[2]!, +dm[3]!, Number(hh), Number(mm));
}

/**
 * 📏 規制延長（smt_ud7、「0.85(km)」「0.85 (km)」形式の実測値）。
 * 単位は表記どおり km で換算しない。渋滞長ではないため
 * congestionLengthKm 等の名前にはしない。読めない・範囲外は null。
 */
function mlitSectionLengthKm(chunk: string): number | null {
  const text = mlitCellText(chunk, 'smt_ud7');
  const m = text?.match(/^(\d+(?:\.\d+)?)\s*\(km\)$/);
  if (!m) return null;
  const value = Number(m[1]);
  return Number.isFinite(value) && value > 0 && value <= 2000 ? value : null;
}

/**
 * 🚗 NEXCO RSS は題名・リンク・発表時刻のみで説明文が無い
 * （実測: item は title/link/author/guid/pubDate のみ）。
 * 題名に明記された項目だけを、形が確かな場合に限り抽出する。
 * 路線名は先頭の路線番号（【E48】等）の直後、区間は IC/JCT 等の
 * 対（⇒・⇔・～）がある場合のみ、原因は「〜に伴う／〜による
 * 通行止め」「〜工事を行います」の明示形のみ。渋滞長・速度・
 * 規制延長・開始／終了予定日時は題名に無いため載せない。
 */
function nexcoTitleFields(title: string): {
  roadName: string | null;
  roadSection: string | null;
  roadSectionStart: string | null;
  roadSectionEnd: string | null;
  roadCause: string | null;
  roadDirection: string | null;
  roadRestrictionType: string | null;
} {
  const t = title.replace(/　/g, ' ').replace(/\s+/g, ' ').trim();
  const nameMatch = t.match(
    /^(?:【[A-Z0-9]+】\s*|[A-Z]\d+[A-Z]?\s+)*([^\s（【]+?(?:自動車道|連絡道路|道路|新道))(?=[\s（]|における|$)/,
  );
  const roadName =
    nameMatch && nameMatch[1]!.length <= 30 ? nameMatch[1]! : null;
  const directions = [
    ...t.matchAll(
      /上り線|下り線|上下線|内・外回り|内外回り|内回り|外回り|両方向/g,
    ),
  ].map(m => m[0]);
  // 💡 入口（内回り）・出口（外回り）のように両方明記された場合のみ
  // 内外回りとし、それ以外は最初に明記された方向だけを採る
  // （複数路線の題名で後段の方向を混ぜない）。
  const roadDirection =
    directions.includes('内回り') && directions.includes('外回り')
      ? '内外回り'
      : (directions[0] ?? null);
  const sectionMatch = t.match(
    /([^\s、・⇒⇔～~【】（）]+?\s?(?:スマートIC|IC|JCT|PA|SA))\s*(?:⇒|⇔|～|~)\s*([^\s、・⇒⇔～~【】（）]+?\s?(?:スマートIC|IC|JCT|PA|SA|料金所))/,
  );
  let roadSectionStart: string | null = null;
  let roadSectionEnd: string | null = null;
  if (sectionMatch) {
    const start = sectionMatch[1]!.replace(/\s/g, '');
    const end = sectionMatch[2]!.replace(/\s/g, '');
    if (
      start.length <= 30 &&
      end.length <= 30 &&
      !/[線回り方向]/.test(start) &&
      !/[線回り方向]/.test(end)
    ) {
      roadSectionStart = start;
      roadSectionEnd = end;
    }
  }
  const typeMatch = t.match(
    /(?:緊急夜間|緊急|夜間)?(?:通行止め|ランプ閉鎖|IC閉鎖|閉鎖)/,
  );
  let roadCause: string | null = null;
  for (const pattern of [
    /([^\s（【～]{2,30}?)に伴う(?:夜間)?通行止め/,
    /^(?:（第\d+報）\s*)?([^\s（【～]{2,30}?)による通行止め/,
    /～([^\s～]{2,30}?工事)を行います～/,
  ]) {
    const m = t.match(pattern);
    if (m) {
      roadCause = m[1]!;
      break;
    }
  }
  return {
    roadName,
    roadSection:
      roadSectionStart && roadSectionEnd
        ? `${roadSectionStart}～${roadSectionEnd}`
        : null,
    roadSectionStart,
    roadSectionEnd,
    roadCause,
    roadDirection,
    roadRestrictionType: typeMatch ? typeMatch[0] : null,
  };
}

/**
 * 🚨 MLIT 道路情報提供システムの地域別通行止めリスト（10ページ）と
 * NEXCO 東日本（ドラぷら）RSS。通行止めなしは正当なゼロである。
 * ポーリングが失敗するのは全取得失敗（または全く認識できない
 * ページ）の場合のみ。詳細ページは一括取得しない（ソースへの配慮）。
 */
export const mlitRoadAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'mlit-road',
  pollIntervalSec: 600,
  requiresCredential: false,
  async fetch(ctx): Promise<RawPayload> {
    const [results, rssResult] = await Promise.all([
      mapLimitSettled(MLIT_REGIONS, 3, async ([code]) => {
        const {body} = await fetchText(
          ctx,
          `${MLIT_ROAD_BASE}/pcTukokiseiList_${code}_1.html`,
          {},
          30_000,
        );
        return {region: code, html: body};
      }),
      mapLimitSettled(
        [NEXCO_RSS_URL],
        1,
        async url => (await fetchText(ctx, url, {}, 30_000)).body,
      ),
    ]);
    const pages = results.filter(
      (r): r is {region: string; html: string} => !(r instanceof Error),
    );
    const rss = typeof rssResult[0] === 'string' ? rssResult[0] : null;
    if (pages.length === 0 && rss === null) {
      throw new SourceFormatError(
        '道路情報（地域別一覧・NEXCO RSS） を取得できませんでした',
      );
    }
    const partialErrors: string[] = [];
    const failedRegions = MLIT_REGIONS.filter(
      (_, i) => results[i] instanceof Error,
    ).map(([, name]) => name);
    if (failedRegions.length) {
      partialErrors.push(
        `道路情報 ${failedRegions.join('・')} を取得できませんでした`,
      );
    }
    if (rss === null) partialErrors.push('NEXCO RSS を取得できませんでした');
    return {
      body: JSON.stringify({
        pages,
        rss,
        ...(partialErrors.length ? {partialErrors} : {}),
      }),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    return parseMlitRoad(raw).items;
  },
  parseActiveSet(raw) {
    // 🚀 coverage は実際に認識できた MLIT 地域ページごと。
    // complete（全地域＋RSS 取得）は scopeKey 導入前イベントの
    // 終了を追加で許可するだけである。既知の NEXCO スコープは
    // 決して許可しない。
    const {items, scopes, rssRead, partialErrors} = parseMlitRoad(raw);
    return {
      events: items,
      coverage: {
        scopes,
        complete: scopes.length === MLIT_REGIONS.length && rssRead,
        ...(partialErrors.length ? {partialErrors} : {}),
      },
    };
  },
});

function parseMlitRoad(raw: string): {
  items: EventInput[];
  scopes: string[];
  rssRead: boolean;
  partialErrors: string[];
} {
  const data = obj(parseJson(raw));
  const items: EventInput[] = [];
  const scopes: string[] = [];
  const partialErrors: string[] = arr(data.partialErrors).filter(
    (e): e is string => typeof e === 'string',
  );
  const seenRegions = new Set<string>();
  const seenExternalIds = new Set<string>();
  let recognized = 0;
  for (const pageRaw of arr(data.pages).slice(0, MLIT_REGIONS.length)) {
    const page = obj(pageRaw);
    const html = strOr(page.html);
    const region = strOr(page.region);
    // 💡 既知の10地域以外でスコープを偽装させない。
    if (
      !MLIT_REGIONS.some(([code]) => code === region) ||
      seenRegions.has(region)
    )
      continue;
    seenRegions.add(region);
    let pageRecognized = false;
    for (const m of [...html.matchAll(MLIT_TBODY_RE)].slice(0, 200)) {
      pageRecognized = true;
      const roadCategory = MLIT_ROAD_CATEGORIES[m[1]!] ?? null;
      const prefCode = m[3]!;
      const body = m[4]!;
      const prefIdx = parseInt(prefCode, 10) - 1;
      if (prefIdx < 0 || prefIdx >= PREFECTURE_NAMES.length) continue;
      const prefecture = PREFECTURE_NAMES[prefIdx]!;
      const blocks = [...body.matchAll(MLIT_TR_RE)]
        .slice(0, 2000)
        .map(mm => ({kind: mm[1]!, block: mm[0]}));
      blocks.forEach(({kind, block}, i) => {
        if (kind !== 'roadClosed' || !block.includes('tukoKiseiDetail')) return;
        let chunk = block;
        const next = blocks[i + 1];
        if (next && !next.block.includes('tukoKiseiDetail'))
          chunk = block + next.block;
        const roadName = capText(mlitCellText(chunk, 'smt_ud2') ?? '', 100);
        let start = capText(mlitCellText(chunk, 'smt_ud3') ?? '', 100) || null;
        let end = capText(mlitCellText(chunk, 'smt_ud4') ?? '', 100) || null;
        if (start?.startsWith('始：')) start = start.slice(2).trim();
        if (end?.startsWith('終：')) end = end.slice(2).trim();
        if (!roadName || !(start || end)) return;
        const section =
          start && end && start !== end ? `${start}～${end}` : (start ?? end)!;
        const dates = mlitCellTexts(chunk, 'smt_ud5');
        const times = mlitCellTexts(chunk, 'smt_ud6');
        const started = mlitDateTime(dates[0], times[0]);
        // 🕐 規制解除予定日時。未定（--/--/--）や開始より前になる
        // 値は信用せず null とする。
        const scheduledEndRaw = mlitDateTime(dates[1], times[1]);
        const restrictionScheduledEndAt =
          scheduledEndRaw && (!started || scheduledEndRaw >= started)
            ? scheduledEndRaw
            : null;
        const cause = capText(mlitCellText(chunk, 'smt_ud8') ?? '', 100);
        const restrictionTypeRaw = mlitCellText(chunk, 'smt_ud1');
        const roadRestrictionType =
          restrictionTypeRaw && MLIT_RESTRICTION_TYPES.has(restrictionTypeRaw)
            ? restrictionTypeRaw
            : null;
        const externalId = `mlit-${region}-${prefecture}-${roadName}-${section}`;
        if (seenExternalIds.has(externalId)) return;
        seenExternalIds.add(externalId);
        items.push({
          sourceId: 'mlit-road',
          externalId,
          kind: 'road-closure',
          title: `${roadName} ${section} 通行止（${cause}）`,
          body: `${prefecture}の${roadName}（${section}）は${cause ? `${cause}のため` : ''}通行止めです。規制期間と迂回路は道路情報で確認してください。`,
          region: prefecture,
          occurredAt: started,
          // 🚗 表示用DTOが読む road* キーと、従来の section/cause の
          // 両形で載せる。roadDirection は一覧に無いため null、
          // 渋滞長・速度は元データに無くキー自体を作らない。
          metadata: {
            prefecture,
            roadName,
            roadSection: section,
            roadSectionStart: start,
            roadSectionEnd: end,
            roadCause: cause || null,
            roadDirection: null,
            roadRestrictionType,
            roadCategory,
            roadSectionLengthKm: mlitSectionLengthKm(chunk),
            restrictionStartedAt: started,
            restrictionScheduledEndAt,
            section,
            cause,
            source: 'mlit',
            scopeKey: `mlit:${region}`,
          },
        });
      });
    }
    if (pageRecognized) {
      recognized++;
      scopes.push(`mlit:${region}`);
    } else {
      partialErrors.push(`${region}: 道路情報ページを認識できませんでした`);
    }
  }
  const rss = typeof data.rss === 'string' ? data.rss : null;
  if (rss) {
    if (rss.includes('<item')) recognized++;
    for (const m of [
      ...rss.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g),
    ].slice(0, 500)) {
      const block = m[1]!;
      const title = capText(xmlTagText(block, 'title') ?? '', 300);
      const rawLink = xmlTagText(block, 'link') ?? '';
      let link: string | null = null;
      try {
        link = assertPublicHttpUrl(rawLink).toString();
      } catch {
        // 💡 不正・非公開 URL はリンクとして残さない。
        link = null;
      }
      // 💡 解除／可能性／渋滞予測は対象外である。
      if (['解除', '可能性', '渋滞予測'].some(w => title.includes(w))) continue;
      if (!title.includes('通行止') && !title.includes('閉鎖')) continue;
      const pubDate = xmlTagText(block, 'pubDate') ?? '';
      const parsedDate = pubDate ? Date.parse(pubDate) : NaN;
      const externalId = link || `nexco-${title}`;
      if (seenExternalIds.has(externalId)) continue;
      seenExternalIds.add(externalId);
      const titleFields = nexcoTitleFields(title);
      items.push({
        sourceId: 'mlit-road',
        externalId,
        kind: 'road-closure',
        title,
        body: capText(xmlTagText(block, 'description') ?? '', 2000) || null,
        region: 'NEXCO東日本',
        occurredAt: Number.isNaN(parsedDate)
          ? null
          : new Date(parsedDate).toISOString(),
        // 💡 RSS はローリングウィンドウ。このスコープが対象になることは
        // 決してないため、NEXCO 項目はフィードからの不在では閉じない。
        // 🚗 MLIT 分と同じ road* キー形にし、題名から確かに読める
        // 項目だけを入れ、無い項目（都道府県・道路種別・規制延長・
        // 開始／解除予定日時）は null とする。発表時刻は開始時刻
        // ではないため restrictionStartedAt には入れない。
        metadata: {
          prefecture: null,
          ...titleFields,
          roadCategory: null,
          roadSectionLengthKm: null,
          restrictionStartedAt: null,
          restrictionScheduledEndAt: null,
          section: titleFields.roadSection,
          cause: titleFields.roadCause,
          source: 'nexco-east',
          link,
          scopeKey: 'nexco-east',
        },
      });
    }
  }
  if (recognized === 0) {
    throw new SourceFormatError('道路情報ページの形式を認識できませんでした');
  }
  return {
    items,
    scopes,
    rssRead: rss !== null && rss.includes('<item'),
    partialErrors,
  };
}
