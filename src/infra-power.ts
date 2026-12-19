import type {EventInput} from '@atlas-earth-signal/earth-signal-core';
import {fetchText, parseJson, SourceFormatError} from './adapter.ts';
import type {FetchContext, RawPayload, SourceAdapter} from './adapter.ts';
import {
  arr,
  capText,
  decodeHtmlEntities,
  jstIsoOrNull,
  mapLimit,
  mapLimitSettled,
  obj,
  parseJapaneseDatetime,
  safeErrorText,
  strOr,
} from './shared.ts';
import type {Obj} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 停電アダプタ（送配電事業者10社）。1事業者の失敗はその
 * スコープだけを除外し、全滅時のみ失敗する。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * power-outage: 送配電事業者10社
 * ------------------
 */
/* ================================================================== */

// ------------------------------------------------------------------
// TEPCO 都道府県別 XML。サイトは全訪問者に固定 cookie
// （teideninfo-auth）を設定し、XML はそれを要求する。これは
// サイト自体の公開 cookie であり、認証情報ではない。TEPCO の
// 再配布制限がこのデータに適用されることに注意。
// ------------------------------------------------------------------
const TEPCO_XML_BASE = 'https://teideninfo.tepco.co.jp/flash/xml/';
const TEPCO_PREFECTURES: Array<[string, string]> = [
  ['08', '茨城県'],
  ['09', '栃木県'],
  ['10', '群馬県'],
  ['11', '埼玉県'],
  ['12', '千葉県'],
  ['13', '東京都'],
  ['14', '神奈川県'],
  ['19', '山梨県'],
  ['22', '静岡県'],
];
const TEPCO_HEADERS = {Cookie: 'teideninfo-auth=sk3PT518'};

const TOHOKU_BASE = 'https://nw.tohoku-epco.co.jp/teideninfo/blackout/';
const TOHOKU_PREFECTURES: Array<[string, string]> = [
  ['02', '青森県'],
  ['03', '岩手県'],
  ['04', '宮城県'],
  ['05', '秋田県'],
  ['06', '山形県'],
  ['07', '福島県'],
  ['15', '新潟県'],
];

const HEPCO_URL = 'https://teiden-info.hepco.co.jp/municipality.html';
const HOKURIKU_BASE = 'https://www.rikuden.co.jp/nw/teiden/f1/now/';
const HOKURIKU_PREFECTURES: Array<[string, string, number]> = [
  ['16', '富山県', 15],
  ['17', '石川県', 19],
  ['18', '福井県', 12],
  ['21', '岐阜県', 2],
];
// ------------------
// 中部電力のページは広域停電のみをカバーする（局所停電は不在）。
// ------------------
const CHUDEN_URL =
  'https://teiden.powergrid.chuden.co.jp/p/teiden_kosu/index.html';
const CHUDEN_PREFECTURES: Array<[string, string]> = [
  ['23', '愛知県'],
  ['24', '三重県'],
  ['21', '岐阜県'],
  ['22', '静岡県'],
  ['20', '長野県'],
];
const KANSAI_BASE = 'https://www.kansai-td.co.jp/interchange/teiden-info/ja/';
const KANSAI_PREFECTURES: Array<[string, string]> = [
  ['27', '大阪府'],
  ['26', '京都府'],
  ['28', '兵庫県'],
  ['29', '奈良県'],
  ['30', '和歌山県'],
  ['25', '滋賀県'],
  ['18', '福井県'],
  ['21', '岐阜県'],
  ['24', '三重県'],
];
const KANSAI_PREFECTURE_CODES = new Set(KANSAI_PREFECTURES.map(([c]) => c));
const KANSAI_WARD_CITY_CODES = new Set(['26100', '27100', '27140', '28100']);
const CHUGOKU_BASE = 'https://www.teideninfo.energia.co.jp/';
const CHUGOKU_PREFECTURES: Array<[string, string]> = [
  ['31', '鳥取県'],
  ['32', '島根県'],
  ['33', '岡山県'],
  ['34', '広島県'],
  ['35', '山口県'],
];
const YONDEN_BASE = 'https://www.yonden.co.jp/nw/teiden-info/';
const YONDEN_PREFECTURES: Array<[string, string, string]> = [
  ['36', '徳島県', 'tokushima'],
  ['37', '香川県', 'kagawa'],
  ['38', '愛媛県', 'ehime'],
  ['39', '高知県', 'kochi'],
];
const KYUDEN_BASE = 'https://www.kyuden.co.jp/td_teiden/xml/';
const KYUDEN_PREFECTURES: Array<[string, string, Record<string, number>]> = [
  ['40', '福岡県', {'01': 23, '02': 15, '03': 19, '04': 15}],
  ['41', '佐賀県', {'01': 4, '02': 16}],
  ['42', '長崎県', {'01': 2, '02': 3, '03': 7, '04': 9}],
  ['43', '熊本県', {'01': 27, '02': 6, '03': 6, '04': 10}],
  ['44', '大分県', {'01': 5, '02': 5, '03': 5, '04': 3}],
  ['45', '宮崎県', {'01': 5, '02': 9, '03': 5, '04': 7}],
  ['46', '鹿児島県', {'01': 13, '02': 16, '03': 9, '04': 5}],
];
const OKIDEN_URL = 'https://www.okidenmail.jp/bosai/api/xml_map_koazaBetsu.php';

const POWER_COMPANY_NAMES: Record<string, [string, string]> = {
  tepco: ['東京電力パワーグリッド', '東京電力'],
  tohoku: ['東北電力ネットワーク', '東北電力'],
  hepco: ['北海道電力ネットワーク', '北海道電力'],
  hokuriku: ['北陸電力送配電', '北陸電力'],
  chuden: ['中部電力パワーグリッド', '中部電力'],
  kansai: ['関西電力送配電', '関西電力'],
  chugoku: ['中国電力ネットワーク', '中国電力'],
  yonden: ['四国電力送配電', '四国電力'],
  kyuden: ['九州電力送配電', '九州電力'],
  okiden: ['沖縄電力', '沖縄電力'],
};

/*
 * ------------------
 * 共通停電パーサ
 * ------------------
 */

interface PowerMuni {
  name: string;
  households: number | null;
  lessThan: boolean;
  districts: string[];
}
interface PowerResult {
  municipalities: PowerMuni[];
  totalHouseholds: number | null;
  reportedAt: string | null;
}

function deviationOk(actual: number, expected: number): boolean {
  const tolerance = Math.max(3, Math.ceil(expected / 4));
  return Math.abs(actual - expected) <= tolerance;
}

function sumKnown(munis: PowerMuni[]): number | null {
  let total: number | null = null;
  for (const m of munis) {
    if (m.households !== null) total = (total ?? 0) + m.households;
  }
  return total;
}

/**
 * ------------------
 * "約200軒" / "10戸未満" / "-" -> [households, lessThan]。読み取り不能 -> [null, false]。
 * ------------------
 */
function parseHouseholdLabel(raw: string): [number | null, boolean] {
  let text = (raw ?? '').replace(/[\s　]+/g, '');
  if (text === '' || text === '-' || text === '―') return [0, false];
  let lessThan = false;
  if (text.endsWith('未満')) {
    lessThan = true;
    text = text.slice(0, -2);
  }
  if (text.endsWith('軒') || text.endsWith('戸')) text = text.slice(0, -1);
  if (text.startsWith('約')) text = text.slice(1);
  const digits = text.replace(/,/g, '');
  if (!/^[0-9]+$/.test(digits)) return [null, false];
  const value = parseInt(digits, 10);
  return value <= 100_000_000 ? [value, lessThan] : [null, false];
}

/**
 * ------------------
 * 実在する JST 日時だけを ISO 化する。
 * ------------------
 */
function jstIso(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
): string | null {
  return jstIsoOrNull(y, mo, d, h, mi);
}

function powerCellText(html: string): string {
  const t = html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(t).replace(/\s+/g, ' ').trim();
}

function tableRows(html: string): string[][] {
  const rows: string[][] = [];
  for (const tr of [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].slice(
    0,
    2000,
  )) {
    const cells = [...tr[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)]
      .slice(0, 50)
      .map(td => powerCellText(td[1]!));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

class PowerParseError extends Error {}

/*
 * ------------------
 * HEPCO（北海道、1ページ）
 * ------------------
 */
function hepcoUpdatedAt(html: string, now: Date): string | null {
  const m = html.match(/(\d{1,2})月(\d{1,2})日\s*(\d{1,2})時(\d{1,2})分現在/);
  if (!m) return null;
  const jstNow = new Date(now.getTime() + 9 * 3600_000);
  let year = jstNow.getUTCFullYear();
  const candidate = Date.UTC(year, +m[1]! - 1, +m[2]!);
  if (
    candidate -
      Date.UTC(
        jstNow.getUTCFullYear(),
        jstNow.getUTCMonth(),
        jstNow.getUTCDate(),
      ) >
    24 * 3600_000
  ) {
    year -= 1;
  }
  return jstIso(year, +m[1]!, +m[2]!, +m[3]!, +m[4]!);
}

function parseHepcoPage(html: string, now: Date): PowerResult {
  const reportedAt = hepcoUpdatedAt(html, now);
  if (html.includes('現在、停電は発生しておりません')) {
    return {municipalities: [], totalHouseholds: 0, reportedAt};
  }
  const rows = tableRows(html);
  const header = rows.findIndex(
    r =>
      r.some(c => c.includes('市区町村名')) &&
      r.some(c => c.includes('停電戸数')),
  );
  if (header < 0)
    throw new PowerParseError(
      '北海道電力: 停電市区町村表の見出しが見つかりませんでした',
    );
  const munis: PowerMuni[] = [];
  for (const row of rows.slice(header + 1)) {
    if (row.length < 2 || !row[0]) continue;
    const [households, lessThan] = parseHouseholdLabel(row[1]!);
    if (households === null)
      throw new PowerParseError(
        `北海道電力: 戸数を解釈できませんでした: ${row[1]}`,
      );
    const districts: string[] = [];
    if (row[2]) {
      for (const addrRaw of row[2].split(/[、,]/)) {
        const addr = addrRaw.trim();
        if (!addr) continue;
        const at = addr.indexOf(row[0]);
        districts.push(at >= 0 ? addr.slice(at + row[0].length) : addr);
      }
    }
    munis.push({name: row[0], households, lessThan, districts});
  }
  if (munis.length === 0)
    throw new PowerParseError('北海道電力: 停電市区町村表に行がありません');
  return {municipalities: munis, totalHouseholds: sumKnown(munis), reportedAt};
}

/*
 * ------------------
 * 北陸（都道府県別ページ、全市区町村掲載）
 * ------------------
 */
function parseHokurikuPage(html: string, expectedUnits: number): PowerResult {
  const munis: PowerMuni[] = [];
  const pat =
    /<tr\s+data-href="(otj050_[^"]+)"><td class="marea">([^<]+)<\/a><\/td>\s*<td><div class="kosu">([^<]*)<\/div><\/td>/g;
  for (const m of html.matchAll(pat)) {
    const [households, lessThan] = parseHouseholdLabel(m[3]!);
    if (households === null)
      throw new PowerParseError(
        `北陸電力: 戸数を解釈できませんでした: ${m[3]}`,
      );
    munis.push({name: m[2]!.trim(), households, lessThan, districts: []});
  }
  if (munis.length === 0)
    throw new PowerParseError('北陸電力: 市区町村行が取れませんでした');
  if (!deviationOk(munis.length, expectedUnits)) {
    throw new PowerParseError(
      `北陸電力: 市区町村数が基準 ${expectedUnits} から大きく外れています (${munis.length} 件)`,
    );
  }
  const tm = html.match(
    /(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?:&nbsp;|\s)*現在/,
  );
  const reportedAt = tm
    ? jstIso(+tm[1]!, +tm[2]!, +tm[3]!, +tm[4]!, +tm[5]!)
    : null;
  return {municipalities: munis, totalHouseholds: sumKnown(munis), reportedAt};
}

/*
 * ------------------
 * 中部電力（1ページ、5県、広域停電のみ）
 * ------------------
 */
function parseChudenPage(html: string): Record<string, PowerResult> {
  const titleAt = html.indexOf('市町村別停電戸数の記録');
  const reportedAt = parseJapaneseDatetime(
    titleAt >= 0 ? html.slice(titleAt) : html,
  );
  const heads = [...html.matchAll(/<h3>([^<]+)<\/h3>/g)];
  const sections = new Map<string, string>();
  heads.forEach((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1]!.index! : html.length;
    sections.set(h[1]!.trim(), html.slice(h.index!, end));
  });
  const result: Record<string, PowerResult> = {};
  for (const [code, name] of CHUDEN_PREFECTURES) {
    const section = sections.get(name);
    if (section === undefined)
      throw new PowerParseError(
        `中部電力: ${name} のセクションが見つかりませんでした`,
      );
    if (section.includes('広域にわたる停電は発生しておりません')) {
      result[code] = {municipalities: [], totalHouseholds: 0, reportedAt};
      continue;
    }
    const table = section.match(
      /<table class="chikitable"[^>]*>([\s\S]*?)<\/table>/,
    );
    if (!table)
      throw new PowerParseError(
        `中部電力: ${name} に停電表も「停電なし」の明示もありません`,
      );
    const rows = tableRows(table[1]!);
    if (rows.length < 2 || !rows[0]!.some(c => c.includes('市町村別'))) {
      throw new PowerParseError(
        `中部電力: ${name} の停電表の形が想定と違います`,
      );
    }
    const munis: PowerMuni[] = [];
    let prefTotal: number | null = null;
    for (const row of rows.slice(1)) {
      let muniName: string, districtText: string, countText: string;
      if (row.length === 4) {
        prefTotal = parseHouseholdLabel(row[0]!)[0];
        [, muniName, districtText, countText] = row as [
          string,
          string,
          string,
          string,
        ];
      } else if (row.length === 3) {
        [muniName, districtText, countText] = row as [string, string, string];
      } else {
        throw new PowerParseError(
          `中部電力: ${name} の停電表の列数が想定と違います (${row.length})`,
        );
      }
      const [households, lessThan] = parseHouseholdLabel(countText);
      if (households === null)
        throw new PowerParseError(
          `中部電力: 戸数を解釈できませんでした: ${countText}`,
        );
      munis.push({
        name: muniName,
        households,
        lessThan,
        districts: districtText
          .split(/[、,]/)
          .map(s => s.trim())
          .filter(Boolean),
      });
    }
    if (munis.length === 0)
      throw new PowerParseError(`中部電力: ${name} の停電表に行がありません`);
    result[code] = {
      municipalities: munis,
      totalHouseholds: prefTotal ?? sumKnown(munis),
      reportedAt,
    };
  }
  return result;
}

/*
 * ------------------
 * 四国電力（四国、都道府県別、事象ブロック）
 * ------------------
 */
function parseYondenPage(html: string): PowerResult {
  const pub = html.match(/pubdate">([^<]+)</);
  const reportedAt = pub ? parseJapaneseDatetime(pub[1]!) : null;
  if (html.includes('停電情報はありません')) {
    return {municipalities: [], totalHouseholds: 0, reportedAt};
  }
  const blocks = html.split('<div class="teiden_cont detail">').slice(1);
  if (blocks.length === 0)
    throw new PowerParseError(
      '四国電力: 停電情報ブロックが見つかりませんでした',
    );
  let total = 0;
  const byCity = new Map<string, PowerMuni>();
  for (const block of blocks) {
    const cm = block.match(/<em>停電戸数<\/em><i>([^<]+)<\/i>/);
    if (!cm)
      throw new PowerParseError('四国電力: 事故ブロックに停電戸数がありません');
    const [households, lessThan] = parseHouseholdLabel(cm[1]!);
    if (households === null)
      throw new PowerParseError(
        `四国電力: 停電戸数を解釈できませんでした: ${cm[1]}`,
      );
    total += households;
    if (!block.includes('class="city"')) {
      throw new PowerParseError(
        '四国電力: 事故ブロックに地域表がありませんでした',
      );
    }
    const cities: Array<[string, string[]]> = [];
    for (const mm of block.matchAll(
      /<td class="city">([^<]*)<\/td>\s*<td class="town">([\s\S]*?)<\/td>/g,
    )) {
      const townsHtml = mm[2]!.replace(/<!--[\s\S]*?-->/g, '');
      const towns = townsHtml
        .replace(/<[^>]+>/g, '')
        .split(/[、,]/)
        .map(t => t.replace(/[\s　]+/g, ' ').trim())
        .filter(Boolean);
      cities.push([mm[1]!.trim(), towns]);
    }
    const realCities = cities.filter(([c]) => c && c !== '―');
    for (const [city, towns] of realCities) {
      const entry = byCity.get(city) ?? {
        name: city,
        households: null,
        lessThan: false,
        districts: [],
      };
      entry.districts.push(...towns);
      // ----------------------------------------------------------------
      // 市別件数は事象ごとにしか存在しない。事象が単一市区町村に
      // またがる場合にのみ帰属させる。
      // ----------------------------------------------------------------
      if (realCities.length === 1) {
        entry.households = (entry.households ?? 0) + households;
        entry.lessThan = entry.lessThan || lessThan;
      }
      byCity.set(city, entry);
    }
  }
  return {
    municipalities: [...byCity.values()],
    totalHouseholds: total,
    reportedAt,
  };
}

/*
 * ------------------
 * 九州電力（静的 XML 集合）
 * ------------------
 */
function parseKyudenRegionList(xml: string): Array<[string, string]> {
  const regions = [
    ...xml.matchAll(
      /<REGION_ID>(\d+)<\/REGION_ID>\s*<REGION_NAME>([^<]+)<\/REGION_NAME>/g,
    ),
  ].map((m): [string, string] => [m[1]!, m[2]!]);
  if (regions.length === 0)
    throw new PowerParseError('九州電力: 地方一覧が取れませんでした');
  return regions;
}

function parseKyudenReleaseDate(xml: string): string | null {
  const m = xml.match(
    /<RELEASE_DATE>(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})<\/RELEASE_DATE>/,
  );
  return m ? jstIso(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!) : null;
}

function parseKyudenRegion(
  xml: string,
  expectedCities: number | undefined,
): PowerMuni[] {
  const munis: PowerMuni[] = [];
  const pat =
    /<DATA>\s*<CITY_ID>(\d+)<\/CITY_ID>\s*<CITY_NAME>([^<]*)<\/CITY_NAME>\s*<BLACKOUT_COUNT>([^<]*)<\/BLACKOUT_COUNT>/g;
  for (const m of xml.matchAll(pat)) {
    const [households, lessThan] = parseHouseholdLabel(m[3]!);
    if (households === null)
      throw new PowerParseError(
        `九州電力: 戸数を解釈できませんでした: ${m[3]}`,
      );
    munis.push({name: m[2]!.trim(), households, lessThan, districts: []});
  }
  if (munis.length === 0)
    throw new PowerParseError('九州電力: 市区町村が取れませんでした');
  if (
    expectedCities !== undefined &&
    !deviationOk(munis.length, expectedCities)
  ) {
    throw new PowerParseError(
      `九州電力: 市区町村数が基準 ${expectedCities} から大きく外れています (${munis.length} 件)`,
    );
  }
  return munis;
}

/*
 * ------------------
 * 関西電力（静的 JSON ツリー）
 * ------------------
 */
interface KansaiNode {
  code: string;
  name: string;
  households: number | null;
  lessThan: boolean;
  children: KansaiNode[];
}

function kansaiNode(
  raw: unknown,
  depth = 0,
  rootCode: string | null = null,
): KansaiNode {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PowerParseError('関西電力: ノードがオブジェクトではありません');
  }
  if (depth > 5)
    throw new PowerParseError(
      '関西電力: 入れ子が深すぎます（形式変更の疑いがあります）',
    );
  const node = raw as Obj;
  let code = node.code;
  let name = node.name;
  if (rootCode !== null) {
    // ------------------
    // 実全地域ファイルはルートのコード／名前を省略し得る。ルートのみ補完する。
    // ------------------
    code = typeof code === 'string' && code ? code : rootCode;
    name = typeof name === 'string' && name ? name : '';
  }
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,16}$/.test(code)) {
    throw new PowerParseError('関西電力: ノードに code がありません');
  }
  if (
    typeof name !== 'string' ||
    name.length > 100 ||
    (!name && rootCode === null)
  ) {
    throw new PowerParseError(`関西電力: ノード ${code} に name がありません`);
  }
  const households = node.number ?? null;
  if (
    households !== null &&
    (typeof households !== 'number' ||
      !Number.isFinite(households) ||
      households < 0 ||
      households > 100_000_000)
  ) {
    throw new PowerParseError(
      `関西電力: ノード ${code} の number が数値ではありません`,
    );
  }
  const lessThan =
    node.lessthan === 1 ||
    node.lessthan === true ||
    (households !== null && households > 0 && households < 10);
  const childrenRaw = node.children ?? [];
  if (!Array.isArray(childrenRaw) || childrenRaw.length > 2000) {
    throw new PowerParseError(
      `関西電力: ノード ${code} の children が配列ではありません`,
    );
  }
  return {
    code,
    name,
    households,
    lessThan: Boolean(lessThan),
    children: childrenRaw.map(c => kansaiNode(c, depth + 1)),
  };
}

function parseKansaiTree(
  text: string,
  expectedCode: string,
): KansaiNode | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new PowerParseError('関西電力: JSON として解釈できませんでした');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new PowerParseError('関西電力: ルートがオブジェクトではありません');
  }
  // ------------------
  // どこにも停電なし
  // ------------------
  if (Object.keys(data).length === 0) return null;
  const root = kansaiNode(data, 0, expectedCode === '00' ? expectedCode : null);
  if (root.code !== expectedCode) {
    throw new PowerParseError(
      `関西電力: ルートの code が ${expectedCode} ではありません (${root.code})`,
    );
  }
  if (expectedCode === '00') {
    for (const pref of root.children) {
      if (!KANSAI_PREFECTURE_CODES.has(pref.code)) {
        throw new PowerParseError(
          `関西電力: 全域ファイルに未知の県コード ${pref.code} があります`,
        );
      }
    }
  }
  return root;
}

function parseKansaiLastModified(text: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const dt = obj(data).datetime;
  if (typeof dt !== 'string') return null;
  const m = dt.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  return m ? jstIsoOrNull(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!) : null;
}

function kansaiTreeToResult(
  prefNode: KansaiNode,
  reportedAt: string | null,
): PowerResult {
  const munis = prefNode.children.map(city => ({
    name: city.name,
    households: city.households,
    lessThan: city.lessThan,
    districts: city.children.slice(0, 100).map(d => capText(d.name, 100)),
  }));
  return {
    municipalities: munis,
    totalHouseholds: prefNode.households ?? sumKnown(munis),
    reportedAt,
  };
}

/*
 * ------------------
 * 中国電力（都道府県別静的 HTML）
 * ------------------
 */
function parseChugokuPage(html: string): PowerResult {
  const plain = html.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
  if (plain.includes('現在発生中の停電はありません')) {
    return {municipalities: [], totalHouseholds: 0, reportedAt: null};
  }
  const munis: PowerMuni[] = [];
  const pat =
    /<tr class="js-leanModal p-table-listLink" data-href="[^"]*">\s*<td>([^<]+)<\/td>\s*<td class="R">([^<]+)<\/td>\s*<\/tr>/g;
  for (const m of html.matchAll(pat)) {
    const [households, lessThan] = parseHouseholdLabel(m[2]!);
    if (households === null)
      throw new PowerParseError(
        `中国電力: 戸数を解釈できませんでした: ${m[2]}`,
      );
    munis.push({name: m[1]!.trim(), households, lessThan, districts: []});
  }
  if (munis.length === 0) {
    throw new PowerParseError(
      '中国電力: 停電中の市区町村行も「停電なし」の明示もありません',
    );
  }
  return {
    municipalities: munis,
    totalHouseholds: sumKnown(munis),
    reportedAt: null,
  };
}

/*
 * ------------------
 * 沖縄電力（静的 XML API）
 * ------------------
 */
function xmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of attrText.matchAll(/([\w-]+)="([^"]*)"/g)) {
    attrs[m[1]!] = decodeHtmlEntities(m[2]!);
  }
  return attrs;
}

function countText(text: string | undefined): number | null {
  if (text === undefined) return null;
  const cleaned = text.replace(/,/g, '').trim();
  if (!/^[0-9]+$/.test(cleaned)) return null;
  const value = parseInt(cleaned, 10);
  return value <= 100_000_000 ? value : null;
}

function parseOkidenDatetime(text: string): string | null {
  const m = text.match(
    /(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2})時(?:(\d{1,2})分)?/,
  );
  return m ? jstIso(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +(m[5] ?? 0)) : null;
}

function parseOkidenMapXml(xml: string): PowerResult {
  const rt = xml.match(/<result_type>(\d+)<\/result_type>/);
  if (!rt) throw new PowerParseError('沖縄電力: result_type がありません');
  if (rt[1] !== '0')
    throw new PowerParseError(
      `沖縄電力: result_type が 0 ではありません (${rt[1]})`,
    );
  const disaster = xml.includes('<cmn_disaster_flg>1</cmn_disaster_flg>');
  const totalTag = disaster
    ? 'pref_power_cut_house_disa'
    : 'pref_power_cut_house';
  const tm = xml.match(new RegExp(`<${totalTag}>([^<]*)</${totalTag}>`));
  const total = countText(tm?.[1]);
  if (total === null)
    throw new PowerParseError(
      `沖縄電力: ${totalTag} が数値として読めませんでした`,
    );
  const dt = xml.match(/<datetime>([^<]*)<\/datetime>/);
  const reportedAt = parseOkidenDatetime(dt?.[1] ?? '');
  const townTag = disaster ? 'power_cut_house_disa' : 'power_cut_house';
  const munis: PowerMuni[] = [];
  for (const town of xml.matchAll(/<town\s+([^>]*)>([\s\S]*?)<\/town>/g)) {
    const attrs = xmlAttrs(town[1]!);
    const body = town[2]!;
    const name = attrs.name;
    if (!name) throw new PowerParseError('沖縄電力: town に name がありません');
    if (disaster && attrs.disaster_flg !== '1') continue;
    const cm = body.match(new RegExp(`<${townTag}>([^<]*)</${townTag}>`));
    const households = countText(cm?.[1]);
    if (households === null) {
      throw new PowerParseError(
        `沖縄電力: ${name} の ${townTag} が数値として読めませんでした`,
      );
    }
    const districts: string[] = [];
    for (const oaza of body.matchAll(/<oaza\s+([^>]*)>([\s\S]*?)<\/oaza>/g)) {
      const oazaName = xmlAttrs(oaza[1]!).name ?? '';
      for (const koaza of oaza[2]!.matchAll(/<koaza\s+([^>]*?)\/?>/g)) {
        const kAttrs = xmlAttrs(koaza[1]!);
        const kName = kAttrs.name;
        if (!kName) continue;
        if (countText(kAttrs.k_tdnNum) === 0) continue;
        districts.push(kName.includes('丁目') ? oazaName + kName : kName);
      }
    }
    munis.push({name, households, lessThan: false, districts});
  }
  const active = munis.filter(m => m.households === null || m.households > 0);
  if (total > 0 && active.length === 0) {
    throw new PowerParseError(
      '沖縄電力: 県合計は停電ありですが市町村を1つも取得できませんでした',
    );
  }
  if (total === 0 && active.length > 0) {
    throw new PowerParseError(
      '沖縄電力: 県合計が 0 なのに停電中の市町村があります',
    );
  }
  return {municipalities: active, totalHouseholds: total, reportedAt};
}

/*
 * ------------------
 * TEPCO / 東北電力（adapters.py 自体で解析）
 * ------------------
 */
function tepcoHouseholds(body: string): number | null {
  const m = body.match(/<停電軒数>([^<]*)<\/停電軒数>/);
  if (!m) return 0;
  const text = m[1]!.trim();
  if (!/^[0-9]+$/.test(text)) return null;
  const value = parseInt(text, 10);
  return value <= 100_000_000 ? value : null;
}

function parseTepcoFeed(prefName: string, xml: string): PowerResult {
  if (!xml.includes('<東京電力停電情報>')) {
    throw new PowerParseError(
      `東京電力: ${prefName} の県別 XML のルート要素がありません`,
    );
  }
  const areas = [
    ...xml.matchAll(/<エリア コード="([0-9]{11})">([\s\S]*?)<\/エリア>/g),
  ];
  if (areas.length < 10) {
    throw new PowerParseError(
      `東京電力: ${prefName} の市区町村が ${areas.length} 件しか取れませんでした`,
    );
  }
  const munis: PowerMuni[] = [];
  for (const m of areas) {
    const nameM = m[2]!.match(/<名前>([^<]+)<\/名前>/);
    const households = tepcoHouseholds(m[2]!);
    if (households === null)
      throw new PowerParseError('東京電力: 停電軒数を解釈できませんでした');
    munis.push({
      name: nameM ? nameM[1]!.trim() : '',
      households,
      lessThan: false,
      districts: [],
    });
    // ------------------
    // externalId の安定性のため地域コードを保持する
    // ------------------
    (munis[munis.length - 1] as PowerMuni & {code?: string}).code = m[1];
  }
  return {
    municipalities: munis,
    totalHouseholds: sumKnown(munis),
    reportedAt: null,
  };
}

function parseTohokuFeed(prefName: string, json: string): PowerResult {
  let doc: Obj;
  try {
    doc = obj(JSON.parse(json));
  } catch {
    throw new PowerParseError(
      `東北電力: ${prefName} の JSON を解釈できませんでした`,
    );
  }
  if (!Array.isArray(doc.details)) {
    throw new PowerParseError(
      `東北電力: ${prefName} の JSON に details がありません`,
    );
  }
  const munis: PowerMuni[] = [];
  const seenNames = new Set<string>();
  for (const dRaw of doc.details.slice(0, 2000)) {
    const d = obj(dRaw);
    const count =
      typeof d.count === 'number' &&
      Number.isInteger(d.count) &&
      d.count >= 0 &&
      d.count <= 100_000_000
        ? d.count
        : null;
    const name = capText(strOr(d.name), 100);
    if (name && seenNames.has(name)) continue;
    if (name) seenNames.add(name);
    const muni: PowerMuni & {code?: string} = {
      name,
      households: count,
      lessThan: false,
      districts: [],
    };
    const codeText =
      typeof d.code === 'number' || typeof d.code === 'string'
        ? String(d.code)
        : '';
    muni.code = /^[A-Za-z0-9_-]{1,32}$/.test(codeText) ? codeText : undefined;
    munis.push(muni);
  }
  return {
    municipalities: munis,
    totalHouseholds: sumKnown(munis),
    reportedAt: null,
  };
}

/*
 * ------------------
 * fetch バンドル
 * ------------------
 */

interface PowerFeed {
  company: string;
  prefCode: string;
  prefName: string;
  raw?: string;
  // ------------------
  // 関西バンドル
  // ------------------
  kansai?: {
    rootText: string;
    lastModifiedText: string | null;
    prefTexts: Record<string, string | null>;
    cityTexts: Record<string, string>;
  };
  // ------------------
  // 九州バンドル
  // ------------------
  kyuden?: {listXml: string; regionXmls: Record<string, string>};
  expectedUnits?: number;
}

async function fetchKansaiFeed(ctx: FetchContext): Promise<PowerFeed> {
  let lastModifiedText: string | null = null;
  try {
    lastModifiedText = (
      await fetchText(ctx, `${KANSAI_BASE}lastmodified-HP.json`)
    ).body;
  } catch {
    // ------------------
    // 報告時刻は補助情報である
    // ------------------
    lastModifiedText = null;
  }
  const rootText = (await fetchText(ctx, `${KANSAI_BASE}00.json`)).body;
  const root = parseKansaiTree(rootText, '00');
  const prefTexts: Record<string, string | null> = {};
  const cityTexts: Record<string, string> = {};
  if (root) {
    const active = new Set(root.children.map(c => c.code));
    for (const [code] of KANSAI_PREFECTURES) {
      if (!active.has(code)) continue;
      let prefText: string | null = null;
      try {
        prefText = (await fetchText(ctx, `${KANSAI_BASE}${code}.json`)).body;
        const tree = parseKansaiTree(prefText, code);
        if (tree) {
          for (const city of tree.children) {
            if (
              KANSAI_WARD_CITY_CODES.has(city.code) &&
              city.children.length === 0
            ) {
              try {
                cityTexts[city.code] = (
                  await fetchText(ctx, `${KANSAI_BASE}${city.code}.json`)
                ).body;
              } catch {
                // ------------------
                // 区詳細は利用不可。市レベルを保持する
                // ------------------
              }
            }
          }
        } else {
          prefText = null;
        }
      } catch {
        // ------------------
        // 都道府県別ファイルは 404 になり得る。parse で集約にフォールバック
        // ------------------
        prefText = null;
      }
      prefTexts[code] = prefText;
    }
  }
  return {
    company: 'kansai',
    prefCode: '00',
    prefName: '関西全域',
    kansai: {rootText, lastModifiedText, prefTexts, cityTexts},
  };
}

function kansaiFeedResults(
  feed: PowerFeed,
): Array<[string, string, PowerResult]> {
  const bundle = feed.kansai!;
  const reportedAt = bundle.lastModifiedText
    ? parseKansaiLastModified(bundle.lastModifiedText)
    : null;
  const root = parseKansaiTree(bundle.rootText, '00');
  const out: Array<[string, string, PowerResult]> = [];
  for (const [code, name] of KANSAI_PREFECTURES) {
    const rootChild = root?.children.find(c => c.code === code);
    if (!rootChild) {
      out.push([
        code,
        name,
        {municipalities: [], totalHouseholds: 0, reportedAt},
      ]);
      continue;
    }
    const prefText = bundle.prefTexts[code];
    const tree = prefText ? parseKansaiTree(prefText, code) : null;
    if (!tree) {
      // ------------------
      // 都道府県別ファイルなし。公式の都道府県集約を出す。
      // ------------------
      out.push([
        code,
        name,
        {
          municipalities: [
            {
              name: '',
              households: rootChild.households,
              lessThan: rootChild.lessThan,
              districts: [],
            },
          ],
          totalHouseholds: rootChild.households,
          reportedAt,
        },
      ]);
      continue;
    }
    for (const city of tree.children) {
      if (KANSAI_WARD_CITY_CODES.has(city.code) && city.children.length === 0) {
        const cityText = bundle.cityTexts[city.code];
        if (cityText) {
          try {
            const cityTree = parseKansaiTree(cityText, city.code);
            if (cityTree) city.children = cityTree.children;
          } catch {
            // ------------------
            // 市レベルを保持する
            // ------------------
          }
        }
      }
    }
    out.push([code, name, kansaiTreeToResult(tree, reportedAt)]);
  }
  return out;
}

/**
 * ------------------------------------------------------------------
 * 一般送配電事業者全10社の停電。イベントになるのは影響世帯が
 * 1世帯以上の市区町村のみ。1つの事業者／都道府県スコープの失敗は
 * そのスコープを除外し、ポーリングが失敗するのは全失敗の場合のみ。
 * 中部電力は広域停電のみをカバーする。（注記: 中部電力／沖縄電力は
 * 一部のネットワークから 403 を返し、キャプチャで検証した。到達性の
 * 確認が必要である。）
 * ------------------------------------------------------------------
 */
export const powerOutageAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'power-outage',
  pollIntervalSec: 600,
  requiresCredential: false,
  async fetch(ctx): Promise<RawPayload> {
    const jobs: Array<() => Promise<PowerFeed[]>> = [];
    for (const [code, name] of TEPCO_PREFECTURES) {
      jobs.push(async () => [
        {
          company: 'tepco',
          prefCode: code,
          prefName: name,
          raw: (
            await fetchText(
              ctx,
              `${TEPCO_XML_BASE}${code}000000000.xml`,
              TEPCO_HEADERS,
            )
          ).body,
        },
      ]);
    }
    for (const [code, name] of TOHOKU_PREFECTURES) {
      jobs.push(async () => [
        {
          company: 'tohoku',
          prefCode: code,
          prefName: name,
          raw: (await fetchText(ctx, `${TOHOKU_BASE}${code}.json`)).body,
        },
      ]);
    }
    jobs.push(async () => [
      {
        company: 'hepco',
        prefCode: '01',
        prefName: '北海道',
        raw: (await fetchText(ctx, HEPCO_URL)).body,
      },
    ]);
    for (const [code, name, expected] of HOKURIKU_PREFECTURES) {
      jobs.push(async () => [
        {
          company: 'hokuriku',
          prefCode: code,
          prefName: name,
          expectedUnits: expected,
          raw: (await fetchText(ctx, `${HOKURIKU_BASE}otj040_${code}.html`))
            .body,
        },
      ]);
    }
    jobs.push(async () => [
      {
        company: 'chuden',
        prefCode: '00',
        prefName: '中部全域',
        raw: (await fetchText(ctx, CHUDEN_URL)).body,
      },
    ]);
    jobs.push(async () => [await fetchKansaiFeed(ctx)]);
    for (const [code, name] of CHUGOKU_PREFECTURES) {
      jobs.push(async () => [
        {
          company: 'chugoku',
          prefCode: code,
          prefName: name,
          raw: (await fetchText(ctx, `${CHUGOKU_BASE}LWC312${code}.html`)).body,
        },
      ]);
    }
    for (const [code, name, slug] of YONDEN_PREFECTURES) {
      jobs.push(async () => [
        {
          company: 'yonden',
          prefCode: code,
          prefName: name,
          raw: (await fetchText(ctx, `${YONDEN_BASE}${slug}.html`)).body,
        },
      ]);
    }
    for (const [code, name] of KYUDEN_PREFECTURES) {
      jobs.push(async () => {
        const listXml = (await fetchText(ctx, `${KYUDEN_BASE}c${code}.xml`))
          .body;
        const regionIds = parseKyudenRegionList(listXml)
          .map(([regionId]) => regionId)
          .filter(id => /^[A-Za-z0-9_-]{1,16}$/.test(id))
          .slice(0, 20);
        const regionBodies = await mapLimit(
          regionIds,
          4,
          async regionId =>
            (await fetchText(ctx, `${KYUDEN_BASE}${code}_${regionId}.xml`))
              .body,
        );
        const regionXmls: Record<string, string> = {};
        regionIds.forEach((regionId, i) => {
          regionXmls[regionId] = regionBodies[i]!;
        });
        return [
          {
            company: 'kyuden',
            prefCode: code,
            prefName: name,
            kyuden: {listXml, regionXmls},
          },
        ];
      });
    }
    jobs.push(async () => [
      {
        company: 'okiden',
        prefCode: '47',
        prefName: '沖縄県',
        raw: (await fetchText(ctx, OKIDEN_URL)).body,
      },
    ]);

    const results = await mapLimitSettled(jobs, 8, job => job());
    const feeds: PowerFeed[] = [];
    const failures: string[] = [];
    for (const r of results) {
      if (r instanceof Error) failures.push(safeErrorText(r));
      else feeds.push(...r);
    }
    if (feeds.length === 0) {
      throw new SourceFormatError(
        `停電情報を1社も取得できませんでした: ${failures.slice(0, 2).join('; ')}`,
      );
    }
    return {
      body: JSON.stringify({
        feeds,
        fetchedAt: ctx.now.toISOString(),
        ...(failures.length
          ? {
              partialErrors: [
                `停電情報 ${failures.length}件の取得に失敗しました`,
              ],
            }
          : {}),
      }),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    return parsePowerOutage(raw).items;
  },
  parseActiveSet(raw) {
    // ------------------------------------------------------------
    // coverage は実際に解析できた事業者×都道府県スコープごと。
    // 失敗したスコープがその市区町村を閉じることは決してない。
    // ------------------------------------------------------------
    const {items, scopes, partialErrors} = parsePowerOutage(raw);
    return {
      events: items,
      coverage: {
        scopes,
        complete: POWER_EXPECTED_SCOPES.every(scope => scopes.includes(scope)),
        ...(partialErrors.length ? {partialErrors} : {}),
      },
    };
  },
});

/**
 * ------------------
 * 停電の全ポーリングが読む全ての事業者×都道府県スコープ。
 * ------------------
 */
const POWER_EXPECTED_SCOPES: string[] = [
  ...TEPCO_PREFECTURES.map(([code]) => `tepco:${code}`),
  ...TOHOKU_PREFECTURES.map(([code]) => `tohoku:${code}`),
  'hepco:01',
  ...HOKURIKU_PREFECTURES.map(([code]) => `hokuriku:${code}`),
  ...CHUDEN_PREFECTURES.map(([code]) => `chuden:${code}`),
  ...KANSAI_PREFECTURES.map(([code]) => `kansai:${code}`),
  ...CHUGOKU_PREFECTURES.map(([code]) => `chugoku:${code}`),
  ...YONDEN_PREFECTURES.map(([code]) => `yonden:${code}`),
  ...KYUDEN_PREFECTURES.map(([code]) => `kyuden:${code}`),
  'okiden:47',
];

/**
 * ------------------------------------------------------------------
 * 事業者ごとに受け付ける都道府県コード→名前。バンドル内の
 * company/prefCode/prefName を信頼せず、スコープ偽装を防ぐ。
 * ------------------------------------------------------------------
 */
const POWER_FEED_PREFECTURES: Record<string, Map<string, string>> = {
  tepco: new Map(TEPCO_PREFECTURES),
  tohoku: new Map(TOHOKU_PREFECTURES),
  hepco: new Map([['01', '北海道']]),
  hokuriku: new Map(HOKURIKU_PREFECTURES.map(([c, n]) => [c, n])),
  chuden: new Map([['00', '中部全域']]),
  kansai: new Map([['00', '関西全域']]),
  chugoku: new Map(CHUGOKU_PREFECTURES),
  yonden: new Map(YONDEN_PREFECTURES.map(([c, n]) => [c, n])),
  kyuden: new Map(KYUDEN_PREFECTURES.map(([c, n]) => [c, n])),
  okiden: new Map([['47', '沖縄県']]),
};

function parsePowerOutage(raw: string): {
  items: EventInput[];
  scopes: string[];
  partialErrors: string[];
} {
  const data = obj(parseJson(raw));
  const fetchedAtRaw =
    typeof data.fetchedAt === 'string' ? new Date(data.fetchedAt) : new Date();
  const fetchedAt = Number.isNaN(fetchedAtRaw.getTime())
    ? new Date()
    : fetchedAtRaw;
  const items: EventInput[] = [];
  const scopes: string[] = [];
  const partialErrors: string[] = arr(data.partialErrors).filter(
    (e): e is string => typeof e === 'string',
  );
  const seenScopes = new Set<string>();
  const seenExternalIds = new Set<string>();

  const emit = (
    company: string,
    prefCode: string,
    prefName: string,
    result: PowerResult,
  ): void => {
    const scope = `${company}:${prefCode}`;
    if (!seenScopes.has(scope)) {
      seenScopes.add(scope);
      scopes.push(scope);
    }
    const [fullName, shortName] = POWER_COMPANY_NAMES[company] ?? [
      company,
      company,
    ];
    for (const muniRaw of result.municipalities.slice(0, 2000)) {
      const muni: PowerMuni & {code?: string} = {
        name: capText(muniRaw.name, 100),
        households: muniRaw.households,
        lessThan: muniRaw.lessThan,
        districts: muniRaw.districts.slice(0, 100).map(d => capText(d, 100)),
        code: (muniRaw as PowerMuni & {code?: string}).code,
      };
      if (
        muni.households === null ||
        !Number.isFinite(muni.households) ||
        muni.households <= 0 ||
        muni.households > 100_000_000
      )
        continue;
      const households = Math.trunc(muni.households);
      let label = muni.lessThan ? '10軒未満' : `約${households}軒`;
      if (company === 'kansai' && households < 10) label = '10軒未満';
      const place = `${prefName}${muni.name}`;
      const code =
        muni.code && /^[A-Za-z0-9_-]{1,32}$/.test(muni.code)
          ? muni.code
          : undefined;
      // ---------------------------------------------------------
      // 事業者＋地域ごとに安定。世帯数はポーリングごとに変わり、
      // 同一性ではなく内容である。事業者／都道府県リストにない
      // 市区町村は復旧したものとする。
      // ---------------------------------------------------------
      const externalId =
        company === 'tepco' && code
          ? `power-tepco-${code}`
          : company === 'tohoku' && code
            ? `power-tohoku-${code}`
            : `power-${company}-${prefCode}-${muni.name || 'pref'}`;
      if (seenExternalIds.has(externalId)) continue;
      seenExternalIds.add(externalId);
      const bodyParts = [
        `${place}で約${households}軒が停電しています。` +
          (muni.districts.length
            ? `対象地区は${muni.districts.join('、')}です。`
            : ''),
        '復旧見込みは電力会社の発表を確認してください。',
      ];
      items.push({
        sourceId: 'power-outage',
        externalId,
        kind: 'power-outage',
        title: `停電情報 ${shortName} ${place} ${label}`,
        body: bodyParts.join(''),
        region: place,
        occurredAt: result.reportedAt,
        metadata: {
          company,
          companyName: fullName,
          prefecture: prefName,
          prefectureCode: prefCode,
          municipality: muni.name || null,
          households,
          lessThan: muni.lessThan,
          districts: muni.districts,
          reportedAt: result.reportedAt,
          scopeKey: `${company}:${prefCode}`,
        },
      });
    }
  };

  const seenFeeds = new Set<string>();
  for (const feedRaw of arr(data.feeds).slice(0, 100)) {
    const feedObj = obj(feedRaw);
    const company = strOr(feedObj.company);
    const prefCode = strOr(feedObj.prefCode);
    const expectedName = POWER_FEED_PREFECTURES[company]?.get(prefCode);
    // ------------------
    // 未知の事業者・都道府県は無視する。
    // ------------------
    if (!expectedName) continue;
    const feedKey = `${company}:${prefCode}`;
    if (seenFeeds.has(feedKey)) continue;
    seenFeeds.add(feedKey);
    const feed = {
      ...feedObj,
      company,
      prefCode,
      prefName: expectedName,
      raw: typeof feedObj.raw === 'string' ? feedObj.raw : undefined,
      expectedUnits:
        typeof feedObj.expectedUnits === 'number'
          ? feedObj.expectedUnits
          : undefined,
    } as unknown as PowerFeed;
    try {
      switch (feed.company) {
        case 'tepco':
          emit(
            feed.company,
            feed.prefCode,
            feed.prefName,
            parseTepcoFeed(feed.prefName, feed.raw ?? ''),
          );
          break;
        case 'tohoku':
          emit(
            feed.company,
            feed.prefCode,
            feed.prefName,
            parseTohokuFeed(feed.prefName, feed.raw ?? ''),
          );
          break;
        case 'hepco':
          emit(
            feed.company,
            feed.prefCode,
            feed.prefName,
            parseHepcoPage(feed.raw ?? '', fetchedAt),
          );
          break;
        case 'hokuriku':
          emit(
            feed.company,
            feed.prefCode,
            feed.prefName,
            parseHokurikuPage(feed.raw ?? '', feed.expectedUnits ?? 0),
          );
          break;
        case 'chuden': {
          const byPref = parseChudenPage(feed.raw ?? '');
          for (const [code, name] of CHUDEN_PREFECTURES) {
            emit(feed.company, code, name, byPref[code]!);
          }
          break;
        }
        case 'kansai':
          for (const [code, name, result] of kansaiFeedResults(feed)) {
            emit(feed.company, code, name, result);
          }
          break;
        case 'chugoku':
          emit(
            feed.company,
            feed.prefCode,
            feed.prefName,
            parseChugokuPage(feed.raw ?? ''),
          );
          break;
        case 'yonden':
          emit(
            feed.company,
            feed.prefCode,
            feed.prefName,
            parseYondenPage(feed.raw ?? ''),
          );
          break;
        case 'kyuden': {
          const expected =
            KYUDEN_PREFECTURES.find(([c]) => c === feed.prefCode)?.[2] ?? {};
          const munis: PowerMuni[] = [];
          for (const [regionId] of parseKyudenRegionList(
            feed.kyuden!.listXml,
          )) {
            munis.push(
              ...parseKyudenRegion(
                feed.kyuden!.regionXmls[regionId] ?? '',
                expected[regionId],
              ),
            );
          }
          emit(feed.company, feed.prefCode, feed.prefName, {
            municipalities: munis,
            totalHouseholds: sumKnown(munis),
            reportedAt: parseKyudenReleaseDate(feed.kyuden!.listXml),
          });
          break;
        }
        case 'okiden':
          emit(
            feed.company,
            feed.prefCode,
            feed.prefName,
            parseOkidenMapXml(feed.raw ?? ''),
          );
          break;
        default:
          // ------------------
          // bundle 内の不明な会社。無視する
          // ------------------
          break;
      }
    } catch (err) {
      // ------------------------------------------------------------
      // スコープ単位の失敗。この事業者／都道府県だけを除外する。
      // （統一したスコープ除外が原則であり、壊れた
      // 1都道府県が他の9事業者を覆い隠すことを避ける。）
      // ------------------------------------------------------------
      if (err instanceof PowerParseError || err instanceof SourceFormatError) {
        partialErrors.push(`${company}:${prefCode}: ${safeErrorText(err)}`);
        continue;
      }
      throw err;
    }
  }
  if (scopes.length === 0) {
    throw new SourceFormatError('停電情報の形式を1社も認識できませんでした');
  }
  return {items, scopes, partialErrors};
}
