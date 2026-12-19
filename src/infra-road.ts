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
 * ------------------------------------------------------------------
 * 道路アダプタ（JARTIC xROAD 観測、MLIT 通行止め＋NEXCO RSS）。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * xroad: JARTIC 交通量（観測のみ、イベントなし）
 * ------------------
 */
/* ================================================================== */

const XROAD_WFS_URL = 'https://api.jartic-open-traffic.org/geoserver';

/**
 * ------------------
 * JARTIC 時刻コード（YYYYMMDDHHMM、JST、5分刻み、遅延調整済み）。
 * ------------------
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
 * ------------------------------------------------------------------
 * WFS 経由の JARTIC 公開交通量。設計上イベントは生成しない。
 * 異常検出には未実装の通常交通ベースラインが必要である。
 * fetch＋形式検証のみ（成功したポーリングは経路が生きていることを
 * 意味する）。parse は [] を返す。
 * ------------------------------------------------------------------
 */
export const xroadAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'xroad',
  pollIntervalSec: 600,
  requiresCredential: false,
  // ------------------
  // 全国 GeoJSON は大きいため、この経路だけ上限を広げる。
  // ------------------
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
    // ------------------
    // 観測のみ。ベースライン異常検出が存在するまでイベントなし
    // ------------------
    return [];
  },
});

/* ================================================================== */
/*
 * ------------------
 * mlit-road: MLIT 道路通行止め＋NEXCO 東日本 RSS
 * ------------------
 */
/* ================================================================== */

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

/**
 * ------------------------------------------------------------------
 * MLIT 道路情報提供システムの地域別通行止めリスト（10ページ）と
 * NEXCO 東日本（ドラぷら）RSS。通行止めなしは正当なゼロである。
 * ポーリングが失敗するのは全取得失敗（または全く認識できない
 * ページ）の場合のみ。詳細ページは一括取得しない（ソースへの配慮）。
 * ------------------------------------------------------------------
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
    // -----------------------------------------------------------
    // coverage は実際に認識できた MLIT 地域ページごと。
    // complete（全地域＋RSS 取得）は scopeKey 導入前イベントの
    // 終了を追加で許可するだけである。既知の NEXCO スコープは
    // 決して許可しない。
    // -----------------------------------------------------------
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
    // ------------------
    // 既知の10地域以外でスコープを偽装させない。
    // ------------------
    if (
      !MLIT_REGIONS.some(([code]) => code === region) ||
      seenRegions.has(region)
    )
      continue;
    seenRegions.add(region);
    let pageRecognized = false;
    for (const m of [...html.matchAll(MLIT_TBODY_RE)].slice(0, 200)) {
      pageRecognized = true;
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
        let started: string | null = null;
        const dateMatch = dates[0]?.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
        if (dateMatch) {
          const [hh, mm] =
            times[0] && /^\d{2}:\d{2}$/.test(times[0])
              ? times[0].split(':')
              : ['00', '00'];
          started = jstIsoOrNull(
            +dateMatch[1]!,
            +dateMatch[2]!,
            +dateMatch[3]!,
            Number(hh),
            Number(mm),
          );
        }
        const cause = capText(mlitCellText(chunk, 'smt_ud8') ?? '', 100);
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
          metadata: {
            prefecture,
            roadName,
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
        // ------------------
        // 不正・非公開 URL はリンクとして残さない。
        // ------------------
        link = null;
      }
      // ------------------
      // 解除／可能性／渋滞予測は対象外である。
      // ------------------
      if (['解除', '可能性', '渋滞予測'].some(w => title.includes(w))) continue;
      if (!title.includes('通行止') && !title.includes('閉鎖')) continue;
      const pubDate = xmlTagText(block, 'pubDate') ?? '';
      const parsedDate = pubDate ? Date.parse(pubDate) : NaN;
      const externalId = link || `nexco-${title}`;
      if (seenExternalIds.has(externalId)) continue;
      seenExternalIds.add(externalId);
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
        // -----------------------------------------------------
        // RSS はローリングウィンドウ。このスコープが対象になることは
        // 決してないため、NEXCO 項目はフィードからの不在では閉じない。
        // -----------------------------------------------------
        metadata: {source: 'nexco-east', link, scopeKey: 'nexco-east'},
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

/* ================================================================== */
