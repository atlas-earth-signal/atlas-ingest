import type {EventInput, Kind} from '@atlas-earth-signal/earth-signal-core';
import {
  arr,
  BoundedCache,
  capText,
  decodeHtmlEntities,
  latitudeOrNull,
  longitudeOrNull,
  numInRange,
  obj,
} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * JMA 電文詳細 XML（各 Atom エントリがリンクする文書）。
 *
 * Atom の内容はごく僅かで、一部種別では1文が加わる程度である。
 * forecast / outlook / marine / 天気概況のエントリには本文が
 * 全くないため、そのカードはほぼ空だった。詳細文書はフィードと
 * 同じ公開の開発者向け XML 配布（docs/data-sources.md: 出典表示
 * 付き PDL 1.0）で、節度を持って取得する。カードに必要な種別
 * のみ、1ポーリングあたり新規文書は最大 JMA_DETAIL_MAX_PER_POLL 件
 * （優先種別が先）、同時実行数に上限を設け、電文 URL でキャッシュ
 * する（文書は不変）ため、定常状態のポーリングでは変更された
 * 電文だけを取得する。生ペイロードに保持するのは以下の構造化
 * サマリのみで、XML 全文ではない。
 * ------------------------------------------------------------------
 */
export const JMA_DETAIL_MAX_PER_POLL = 80;
/**
 * ------------------
 * 気象庁詳細XMLの同時取得数。提供元へ負荷をかけすぎない上限。
 * ------------------
 */
export const JMA_DETAIL_CONCURRENCY = 4;
const JMA_DETAIL_CACHE_MAX = 4000;

/**
 * ------------------
 * 詳細取得の価値がある種別。優先度が高い順。
 * ------------------
 */
export const JMA_DETAIL_KIND_PRIORITY: Readonly<Partial<Record<Kind, number>>> =
  Object.freeze({
    volcano: 0,
    warning: 0,
    'marine-warning': 0,
    sediment: 0,
    flood: 0,
    tornado: 0,
    'record-rain': 0,
    'linear-rain': 0,
    typhoon: 0,
    'weather-info': 1,
    'quake-advisory': 1,
    'tide-info': 1,
    forecast: 2,
    outlook: 2,
    'marine-forecast': 2,
  });

/**
 * ------------------
 * 気象庁詳細XMLから読めた項目。ない項目は null のままにする。
 * ------------------
 */
export interface JmaDetail {
  /**
   * ------------------
   * 見出し文（その後の文）。存在する場合。
   * ------------------
   */
  headlineText: string | null;
  /**
   * ------------------
   * 長文の本文（気象情報・天気概況）。空白を正規化済み。
   * ------------------
   */
  bodyText: string | null;
  /**
   * ------------------
   * 有効な現象名（例: ["雷注意報"] / ["海上強風警報"]）。
   * ------------------
   */
  phenomena: string[];
  /**
   * ------------------
   * 現象が適用される地域。
   * ------------------
   */
  areas: string[];
  /**
   * ------------------
   * 天気サマリ値を順に並べたもの（例: ["晴れ","くもり"]）。
   * ------------------
   */
  weather: string[];
  wind: string | null;
  wave: string | null;
  tempMin: number | null;
  tempMax: number | null;
  /**
   * ------------------
   * 文から解析した噴火警戒レベルと公式ラベル。
   * ------------------
   */
  volcanoLevel: number | null;
  volcanoLevelLabel: string | null;
  volcanoName: string | null;
  latitude: number | null;
  longitude: number | null;
  /**
   * ------------------
   * 降灰予報の構造化詳細（時間帯別の降灰範囲等）。無ければ null。
   * ------------------
   */
  ashfall: VolcanoAshfallInfo | null;
}

/**
 * ------------------
 * 降灰予報の時間帯ごとの降灰範囲（互換API契約の同名型と同形）。
 * ------------------
 */
export interface VolcanoAshfallWindow {
  /**
   * ------------------
   * 予報の開始時刻（ISO 8601 原表記）。
   * ------------------
   */
  startTime: string;
  /**
   * ------------------
   * 予報の終了時刻（ISO 8601 原表記）。
   * ------------------
   */
  endTime: string;
  /**
   * ------------------
   * 降灰範囲ポリゴン（頂点列、10進数度）。
   * ------------------
   */
  polygon: {lat: number; lon: number}[];
  /**
   * ------------------
   * 降灰の方向（16方位の漢字表記）。無ければ null。
   * ------------------
   */
  direction: string | null;
  /**
   * ------------------
   * 降灰の到達距離（km）。無ければ null。
   * ------------------
   */
  distanceKm: number | null;
  /**
   * ------------------
   * その時間帯・範囲の対象市町村（都道府県名つき）。
   * ------------------
   */
  areas: string[];
}

/**
 * ------------------
 * 降灰予報の構造化詳細（互換API契約の同名型と同形）。
 * ------------------
 */
export interface VolcanoAshfallInfo {
  /**
   * ------------------
   * 時間帯ごとの降灰範囲。
   * ------------------
   */
  windows: VolcanoAshfallWindow[];
  /**
   * ------------------
   * 小さな噴石の到達距離（km、全時間帯の最大）。無ければ null。
   * ------------------
   */
  ejectaDistanceKm: number | null;
  /**
   * ------------------
   * 小さな噴石の大きさ（cm、全時間帯の最大）。無ければ null。
   * ------------------
   */
  ejectaSizeCm: number | null;
}

// ------------------------------------------------------------------
// 保持上限。降灰予報の対象市町村は実測で最大16件（桜島）だが、
// 大規模噴火ではさらに増えるため火山電文は64件まで保持する。
// 他種別は従来どおり12件で切り、既存イベントの内容ハッシュを
// 不必要に変えない（再投稿の誘発を避ける）。
// ------------------------------------------------------------------
const AREAS_CAP = 12;
const VOLCANO_AREAS_CAP = 64;
const ASHFALL_WINDOWS_CAP = 12;
const ASHFALL_POLYGON_POINTS_CAP = 512;

// ------------------
// 電文 URL は不変だがフィードの窓は進むため、LRU で上限を保つ。
// ------------------
const detailCache = new BoundedCache<JmaDetail>(JMA_DETAIL_CACHE_MAX);

/**
 * ------------------
 * 詳細XMLの解析結果キャッシュを読む。なければ undefined。
 * ------------------
 */
export function jmaDetailCacheGet(url: string): JmaDetail | undefined {
  return detailCache.get(url);
}

/**
 * ------------------
 * 詳細XMLの解析結果をキャッシュする（上限付きで古い順に捨てる）。
 * ------------------
 */
export function jmaDetailCacheSet(url: string, detail: JmaDetail): void {
  detailCache.set(url, detail);
}

function decodeXml(text: string): string {
  return decodeHtmlEntities(text.replace(/<!\[CDATA\[|\]\]>/g, ''));
}

function tagTexts(xml: string, tag: string): string[] {
  const out: string[] = [];
  for (const m of xml.matchAll(
    new RegExp(
      `<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag}>`,
      'g',
    ),
  )) {
    const text = decodeXml(m[1]!)
      .replace(/<[^>]+>/g, '')
      .trim();
    if (text) out.push(text);
  }
  return out;
}

function section(xml: string, tag: string): string {
  const m = xml.match(
    new RegExp(
      `<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag}>`,
    ),
  );
  return m?.[1] ?? '';
}

/**
 * ------------------
 * JMA 座標 "+3047.58+13018.32+704/" = 度 + 分/100。
 * ------------------
 */
export function parseJmaCoordinate(
  raw: string | null,
): {latitude: number; longitude: number} | null {
  if (!raw) return null;
  const m = raw.match(/^([+-])(\d{2})(\d{2}\.\d+)([+-])(\d{3})(\d{2}\.\d+)/);
  if (!m) return null;
  const latitude = (Number(m[2]) + Number(m[3]) / 60) * (m[1] === '-' ? -1 : 1);
  const longitude =
    (Number(m[5]) + Number(m[6]) / 60) * (m[4] === '-' ? -1 : 1);
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return {latitude, longitude};
}

/**
 * ------------------------------------------------------------------
 * 海上 Wind/Wave 要素には予報の段落全体が入ることがある。
 * カードの行に載せるのは短い値だけである。
 * ------------------------------------------------------------------
 */
function shortOrNull(text: string | undefined): string | null {
  if (!text) return null;
  const clean = text.replace(/[　\s]+/g, ' ').trim();
  return clean.length <= 60 ? clean : null;
}

const INACTIVE_KIND = /^(なし|発表なし|警報・注意報は発表されていません)$/;

/**
 * ------------------------------------------------------------------
 * 降灰ポリゴン "+32.9636+131.2400/+32.9672+131.2600/…" を頂点列へ。
 * 座標は10進数度（度分表記の Coordinate とは別形式）。読めない
 * 頂点は捨て、上限を超えた分は切り捨てる。
 * ------------------------------------------------------------------
 */
function parseAshfallPolygon(
  raw: string | undefined,
): {lat: number; lon: number}[] {
  if (!raw) return [];
  const points: {lat: number; lon: number}[] = [];
  for (const part of raw.split('/')) {
    const m = part.trim().match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)$/);
    if (!m) continue;
    const lat = latitudeOrNull(Number(m[1]));
    const lon = longitudeOrNull(Number(m[2]));
    if (lat === null || lon === null) continue;
    points.push({lat, lon});
    if (points.length >= ASHFALL_POLYGON_POINTS_CAP) break;
  }
  return points;
}

/**
 * ------------------
 * 数値要素のテキストを範囲内の数値へ。読めなければ null。
 * ------------------
 */
function numberOrNull(
  text: string | undefined,
  min: number,
  max: number,
): number | null {
  if (text === undefined || text.trim() === '') return null;
  return numInRange(Number(text), min, max);
}

/**
 * ------------------------------------------------------------------
 * 降灰予報（Body > AshInfos > AshInfo）の構造化解析。時間帯ごとに
 * 「降灰」項目（ポリゴン・方向・到達距離・対象市町村）と
 * 「小さな噴石の落下」項目（大きさ・到達距離）が並ぶ。噴石は
 * 全時間帯の最大値を代表値にする。AshInfo が無い電文では null。
 * ------------------------------------------------------------------
 */
function parseAshfall(xml: string): VolcanoAshfallInfo | null {
  const windows: VolcanoAshfallWindow[] = [];
  let ejectaDistanceKm: number | null = null;
  let ejectaSizeCm: number | null = null;
  for (const ashInfo of xml.matchAll(
    /<(?:\w+:)?AshInfo(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?AshInfo>/g,
  )) {
    const block = ashInfo[1]!;
    const startTime = tagTexts(block, 'StartTime')[0];
    const endTime = tagTexts(block, 'EndTime')[0];
    for (const item of block.matchAll(
      /<(?:\w+:)?Item>([\s\S]*?)<\/(?:\w+:)?Item>/g,
    )) {
      const itemBlock = item[1]!;
      const name = tagTexts(section(itemBlock, 'Kind'), 'Name')[0];
      if (name === '小さな噴石の落下') {
        const distance = numberOrNull(
          tagTexts(itemBlock, 'Distance')[0],
          0,
          200,
        );
        if (
          distance !== null &&
          (ejectaDistanceKm === null || distance > ejectaDistanceKm)
        ) {
          ejectaDistanceKm = distance;
        }
        const size = numberOrNull(tagTexts(itemBlock, 'Size')[0], 0, 100);
        if (size !== null && (ejectaSizeCm === null || size > ejectaSizeCm)) {
          ejectaSizeCm = size;
        }
        continue;
      }
      if (name !== '降灰') continue;
      if (
        !startTime ||
        !endTime ||
        !/^\d{4}-\d{2}-\d{2}T/.test(startTime) ||
        !/^\d{4}-\d{2}-\d{2}T/.test(endTime) ||
        windows.length >= ASHFALL_WINDOWS_CAP
      ) {
        continue;
      }
      const direction = tagTexts(itemBlock, 'PlumeDirection')[0];
      const areas: string[] = [];
      for (const area of tagTexts(section(itemBlock, 'Areas'), 'Name')) {
        if (!areas.includes(area) && areas.length < VOLCANO_AREAS_CAP) {
          areas.push(capText(area, 100));
        }
      }
      // ----------------------------------------------------------------
      // 1時間帯に離れた小ポリゴンが複数付くことがある（実測: 桜島
      // 2026-12-14 09時窓は165点＋5点＋7点）。型は1ポリゴンのため
      // 最大の主範囲だけを保持し、連結して偽の塗りを作らない。
      // ----------------------------------------------------------------
      const polygon = tagTexts(itemBlock, 'Polygon')
        .map(parseAshfallPolygon)
        .sort((a, b) => b.length - a.length)[0];
      windows.push({
        startTime: capText(startTime, 40),
        endTime: capText(endTime, 40),
        polygon: polygon ?? [],
        direction: direction ? capText(direction, 20) : null,
        distanceKm: numberOrNull(tagTexts(itemBlock, 'Distance')[0], 0, 2000),
        areas,
      });
    }
  }
  if (!windows.length && ejectaDistanceKm === null) return null;
  return {windows, ejectaDistanceKm, ejectaSizeCm};
}

/**
 * ------------------
 * 気象庁詳細XMLを解析する。現象名らしい項目だけを拾う。
 * ------------------
 */
export function parseJmaDetail(xml: string): JmaDetail {
  const headline = section(xml, 'Headline');
  const headlineText = tagTexts(headline, 'Text')[0]
    ? capText(tagTexts(headline, 'Text')[0]!, 900)
    : null;
  // ------------------------------------------------------------------
  // 本文。見出しの外にある最長の <Text>（気象情報の
  // ［気象概況］［防災事項］…、天気概況）。短いラベル文はノイズ。
  // ------------------------------------------------------------------
  const bodyTexts = tagTexts(xml, 'Text')
    .slice(0, 200)
    .filter(t => t !== headlineText && t.length >= 30)
    .sort((a, b) => b.length - a.length);
  const bodyText = bodyTexts[0]
    ? bodyTexts[0]
        .replace(/[　\s]+/g, ' ')
        .trim()
        .slice(0, 900)
    : null;

  // ----------------------------------------------------------------
  // Item > Kind > Name と Areas > Area > Name の組。予報項目は
  // 時間帯（今夜/明日）にも Kind/Name を使うため、現象らしく見える
  // 名前（…警報/注意報/予報/情報、または既知の名詞）だけを数え、
  // 時間帯の名前は明示的に除外する。
  // ----------------------------------------------------------------
  const phenomena: string[] = [];
  const areas: string[] = [];
  // ----------------------------------------------------------------
  // 火山名そのものは対象地域ではない。降灰予報の先頭項目
  // 「降灰予報（定時）」の Areas（codeType="火山名"）が火山名を
  // 持つため、そのまま集めると detailAreas の先頭に火山名が混入し、
  // 対象市町村の件数が1件多く数えられる。codeType で除外し、
  // 火山名の解決（題名から読めない場合の代替）にも使う。
  // ----------------------------------------------------------------
  const volcanoAreaNames: string[] = [];
  for (const item of xml.matchAll(
    /<(?:\w+:)?Item>([\s\S]*?)<\/(?:\w+:)?Item>/g,
  )) {
    const block = item[1]!;
    const kindBlock = section(block, 'Kind');
    const name = tagTexts(kindBlock, 'Name')[0];
    if (!name || INACTIVE_KIND.test(name)) continue;
    if (
      !/(警報|注意報|予報|情報|降灰|噴石|火砕流|溶岩|泥流|洪水|土砂|竜巻|高潮|波浪|強風|濃霧|着氷|着雪|雷|大雨|大雪|暴風|乾燥|低温|霜|なだれ|融雪|濃霧)/.test(
        name,
      )
    ) {
      continue;
    }
    if (!phenomena.includes(name) && phenomena.length < 32) {
      phenomena.push(capText(name, 100));
    }
    for (const areasBlock of block.matchAll(
      /<(?:\w+:)?Areas(\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?Areas>/g,
    )) {
      const isVolcanoName = /codeType="火山名"/.test(areasBlock[1] ?? '');
      for (const area of tagTexts(areasBlock[2]!, 'Name').slice(0, 100)) {
        if (isVolcanoName) {
          if (!volcanoAreaNames.includes(area)) {
            volcanoAreaNames.push(capText(area, 100));
          }
        } else if (!areas.includes(area) && areas.length < VOLCANO_AREAS_CAP) {
          areas.push(capText(area, 100));
        }
      }
    }
  }

  // ---------------------------------------------------------------
  // 早期注意情報。PossibilityRankOfWarning の条件は、予想される
  // ものがなければ「値なし」、そうでなければ [中]/[高] のようなランク。
  // ---------------------------------------------------------------
  const possibility = new Map<string, string>();
  for (const m of xml.matchAll(
    /PossibilityRankOfWarning[^>]*type="([^"]+)"[^>]*condition="([^"]+)"/g,
  )) {
    if (m[2] !== '値なし' && !possibility.has(m[1]!)) {
      possibility.set(m[1]!, m[2]!);
    }
  }
  const weather: string[] = [];
  for (const w of tagTexts(xml, 'Weather')) {
    if (!weather.includes(w)) weather.push(w);
    if (weather.length >= 4) break;
  }
  const temps = tagTexts(xml, 'Temperature')
    .slice(0, 100)
    .map(t => numInRange(Number(t), -60, 60))
    .filter((n): n is number => n !== null);

  const allText = `${headlineText ?? ''} ${bodyText ?? ''}`;
  const levelMatch = allText.match(
    /噴火警戒レベル\s*([０-９0-9])\s*[（(]([^）)]+)[）)]/,
  );
  const volcanoLevelRaw = levelMatch
    ? Number(
        levelMatch[1]!.replace(/[０-９]/g, c =>
          String('０１２３４５６７８９'.indexOf(c)),
        ),
      )
    : null;
  const volcanoLevel =
    volcanoLevelRaw !== null && volcanoLevelRaw >= 1 && volcanoLevelRaw <= 5
      ? volcanoLevelRaw
      : null;
  const titleText = tagTexts(xml, 'Title').join(' ');
  const volcanoName =
    titleText.match(/火山名[　\s]+(\S+?)[　\s]/)?.[1] ??
    volcanoAreaNames[0] ??
    null;
  const coord = parseJmaCoordinate(tagTexts(xml, 'Coordinate')[0] ?? null);
  const ashfall = parseAshfall(xml);
  // ----------------------------------------------------------------
  // codeType の無い電文でも火山名が地域へ混入しないよう、解決した
  // 火山名と同名の地域は落とす。保持上限は火山電文（降灰予報・
  // 噴火警報等で対象市町村が12件を超える）だけ広げる。
  // ----------------------------------------------------------------
  const targetAreas = areas.filter(area => area !== volcanoName);
  const areasCap = ashfall || volcanoName ? VOLCANO_AREAS_CAP : AREAS_CAP;

  return {
    headlineText,
    bodyText,
    phenomena: (phenomena.length
      ? phenomena
      : [...possibility.entries()].map(([t, c]) => `${t}${c}`)
    ).slice(0, 8),
    areas: targetAreas.slice(0, areasCap),
    weather,
    wind: shortOrNull(tagTexts(xml, 'Wind')[0]),
    wave: shortOrNull(tagTexts(xml, 'Wave')[0]),
    tempMin: temps.length ? Math.min(...temps) : null,
    tempMax: temps.length ? Math.max(...temps) : null,
    volcanoLevel,
    volcanoLevelLabel: levelMatch?.[2] ?? null,
    volcanoName,
    latitude: coord?.latitude ?? null,
    longitude: coord?.longitude ?? null,
    ashfall,
  };
}

/**
 * ------------------------------------------------------------------
 * 詳細サマリをフィードイベントへ統合する。まず構造化された本文行
 * （速報補足の事実文が存在するように）、次に見出し／本文テキスト。
 * 値を捏造することは決してなく、ないフィールドはないままにする。
 * ------------------------------------------------------------------
 */
export function applyJmaDetail(
  event: EventInput,
  detail: JmaDetail,
): EventInput {
  const lines: string[] = [];
  if (detail.phenomena.length) {
    const label =
      event.kind === 'volcano'
        ? '発表内容'
        : event.kind.includes('marine')
          ? '海上警報・予報'
          : '発表中';
    lines.push(
      `${label}：${detail.phenomena.join('・')}` +
        (detail.areas.length
          ? `（${detail.areas.slice(0, 6).join('、')}` +
            `${detail.areas.length > 6 ? 'ほか' : ''}）`
          : ''),
    );
  }
  if (
    detail.weather.length &&
    (event.kind === 'forecast' ||
      event.kind === 'outlook' ||
      event.kind === 'marine-forecast')
  ) {
    lines.push(
      `天気：${detail.weather.join(' → ')}` +
        (detail.tempMin !== null && detail.tempMax !== null
          ? `。気温は${detail.tempMin}度から${detail.tempMax}度です。`
          : '。'),
    );
  }
  if (detail.wind) lines.push(`風：${detail.wind}`);
  if (detail.wave) lines.push(`波：${detail.wave}`);
  if (
    detail.volcanoLevel !== null &&
    !(detail.headlineText ?? '').includes('噴火警戒レベル')
  ) {
    lines.push(
      `噴火警戒レベル${detail.volcanoLevel}` +
        (detail.volcanoLevelLabel ? `（${detail.volcanoLevelLabel}）` : '') +
        'です。',
    );
  }
  if (
    event.kind === 'outlook' &&
    !detail.phenomena.length &&
    !detail.weather.length &&
    !detail.bodyText
  ) {
    lines.push('対象期間に警報級の可能性は発表されていません。');
  }
  const text = detail.bodyText ?? detail.headlineText;
  if (text && !(event.body ?? '').includes(text.slice(0, 40))) {
    lines.push(text);
  } else if (event.body) {
    lines.push(event.body);
  }
  const metadata: Record<string, unknown> = {
    ...(event.metadata ?? {}),
    detail: true,
    ...(detail.phenomena.length ? {phenomena: detail.phenomena} : {}),
    ...(detail.areas.length ? {detailAreas: detail.areas} : {}),
    ...(detail.weather.length ? {weather: detail.weather} : {}),
    ...(detail.tempMin !== null ? {tempMin: detail.tempMin} : {}),
    ...(detail.tempMax !== null ? {tempMax: detail.tempMax} : {}),
    ...(detail.volcanoLevel !== null
      ? {
          level: detail.volcanoLevel,
          volcanoLevelLabel: detail.volcanoLevelLabel,
        }
      : {}),
    // ------------------
    // 降灰予報の構造化詳細。互換DTOがそのまま ashfall へ運ぶ。
    // ------------------
    ...(detail.ashfall ? {ashfall: detail.ashfall} : {}),
  };
  return {
    ...event,
    body: lines.filter(Boolean).join('\n') || event.body || null,
    region:
      event.region ??
      detail.volcanoName ??
      (detail.areas.length ? detail.areas.slice(0, 3).join('、') : null),
    latitude: event.latitude ?? detail.latitude,
    longitude: event.longitude ?? detail.longitude,
    metadata,
  };
}

/**
 * ------------------------------------------------------------------
 * 生ペイロードに埋め込まれた降灰予報の構造化詳細を検証する。
 * 形が崩れた時間帯は捨て、残らなければ null（降灰なしとして扱う）。
 * 上限・範囲は parseAshfall と同じにそろえる。
 * ------------------------------------------------------------------
 */
function validateAshfall(value: unknown): VolcanoAshfallInfo | null {
  const a = obj(value);
  const windows: VolcanoAshfallWindow[] = [];
  for (const raw of arr(a.windows).slice(0, ASHFALL_WINDOWS_CAP)) {
    const w = obj(raw);
    const startTime = typeof w.startTime === 'string' ? w.startTime : '';
    const endTime = typeof w.endTime === 'string' ? w.endTime : '';
    if (
      !/^\d{4}-\d{2}-\d{2}T/.test(startTime) ||
      !/^\d{4}-\d{2}-\d{2}T/.test(endTime)
    ) {
      continue;
    }
    const polygon: {lat: number; lon: number}[] = [];
    for (const rawPoint of arr(w.polygon).slice(
      0,
      ASHFALL_POLYGON_POINTS_CAP,
    )) {
      const p = obj(rawPoint);
      const lat = latitudeOrNull(typeof p.lat === 'number' ? p.lat : null);
      const lon = longitudeOrNull(typeof p.lon === 'number' ? p.lon : null);
      if (lat !== null && lon !== null) polygon.push({lat, lon});
    }
    windows.push({
      startTime: capText(startTime, 40),
      endTime: capText(endTime, 40),
      polygon,
      direction:
        typeof w.direction === 'string' && w.direction.trim()
          ? capText(w.direction, 20)
          : null,
      distanceKm: numInRange(
        typeof w.distanceKm === 'number' ? w.distanceKm : null,
        0,
        2000,
      ),
      areas: arr(w.areas)
        .filter((item): item is string => typeof item === 'string')
        .slice(0, VOLCANO_AREAS_CAP)
        .map(item => capText(item, 100)),
    });
  }
  const ejectaDistanceKm = numInRange(
    typeof a.ejectaDistanceKm === 'number' ? a.ejectaDistanceKm : null,
    0,
    200,
  );
  const ejectaSizeCm = numInRange(
    typeof a.ejectaSizeCm === 'number' ? a.ejectaSizeCm : null,
    0,
    100,
  );
  if (!windows.length && ejectaDistanceKm === null) return null;
  return {windows, ejectaDistanceKm, ejectaSizeCm};
}

/**
 * ------------------------------------------------------------------
 * 生ペイロードに埋め込まれた詳細サマリ（再処理経路）を検証する。
 * 形が崩れていれば null を返し、見出しのみのイベントに落とす
 * （型の合わない値で applyJmaDetail が例外を投げない）。
 * ------------------------------------------------------------------
 */
export function validateJmaDetail(value: unknown): JmaDetail | null {
  const d = obj(value);
  const textOrNull = (v: unknown, max: number): string | null =>
    typeof v === 'string' && v.trim() ? capText(v, max) : null;
  const stringList = (v: unknown, maxItems: number): string[] =>
    Array.isArray(v)
      ? v
          .filter((item): item is string => typeof item === 'string')
          .slice(0, maxItems)
          .map(item => capText(item, 100))
      : [];
  if (!('phenomena' in d) && !('headlineText' in d) && !('bodyText' in d)) {
    return null;
  }
  const ashfall = validateAshfall(d.ashfall);
  const volcanoName = textOrNull(d.volcanoName, 100);
  return {
    headlineText: textOrNull(d.headlineText, 900),
    bodyText: textOrNull(d.bodyText, 900),
    phenomena: stringList(d.phenomena, 8),
    // ------------------
    // 火山電文だけ対象市町村の保持上限を広げる（parse 側と同条件）。
    // ------------------
    areas: stringList(
      d.areas,
      ashfall || volcanoName ? VOLCANO_AREAS_CAP : AREAS_CAP,
    ).filter(area => area !== volcanoName),
    weather: stringList(d.weather, 4),
    wind: textOrNull(d.wind, 60),
    wave: textOrNull(d.wave, 60),
    tempMin: numInRange(
      typeof d.tempMin === 'number' ? d.tempMin : null,
      -60,
      60,
    ),
    tempMax: numInRange(
      typeof d.tempMax === 'number' ? d.tempMax : null,
      -60,
      60,
    ),
    volcanoLevel: numInRange(
      typeof d.volcanoLevel === 'number' ? d.volcanoLevel : null,
      1,
      5,
    ),
    volcanoLevelLabel: textOrNull(d.volcanoLevelLabel, 100),
    volcanoName,
    latitude: latitudeOrNull(
      typeof d.latitude === 'number' ? d.latitude : null,
    ),
    longitude: longitudeOrNull(
      typeof d.longitude === 'number' ? d.longitude : null,
    ),
    ashfall,
  };
}
