import type {EventInput, Severity} from '@atlas-earth-signal/earth-signal-core';
import {fetchText, parseJson, SourceFormatError} from './adapter.ts';
import type {FetchContext, RawPayload, SourceAdapter} from './adapter.ts';
import {
  arr,
  BoundedCache,
  capText,
  decodeHtmlEntities,
  htmlToText,
  jstIsoOrNull,
  mapLimit,
  mapLimitSettled,
  normalizeDigits,
  obj,
  prefectureNameByCode,
  safeErrorText,
  strOr,
} from './shared.ts';
import type {Obj} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 避難情報アダプタ（公式都道府県ポータル＋Yahoo フォールバック）。
 * 1都道府県の失敗はそのスコープだけを除外し、全滅時のみ失敗する。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * HTML/テキストヘルパー
 * ------------------
 */

function parseCount(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const t = normalizeDigits(raw).replace(/,/g, '').trim();
  if (t === '' || t === '－' || t === '-') return null;
  const m = t.match(/^\s*([0-9]+)/);
  const value = m ? parseInt(m[1]!, 10) : null;
  return value !== null && value <= 100_000_000 ? value : null;
}

/**
 * ------------------------------------------------------------------
 * 法定カテゴリ名からの警戒レベル。
 * 緊急安全確保=5 / 避難指示=4 / 高齢者等避難=3（旧名称も対応付ける）。
 * ------------------------------------------------------------------
 */
export function evacLevelFromCategory(category: string): number | null {
  if (category.includes('緊急安全確保')) return 5;
  if (category.includes('避難指示')) return 4;
  if (category.includes('高齢者等避難')) return 3;
  if (category.includes('避難準備')) return 3;
  if (category.includes('避難勧告')) return 4;
  return null;
}

function evacSeverity(level: number | null): Severity {
  if (level === 5) return 'critical';
  if (level === 3) return 'medium';
  // ------------------
  // レベル4、または不明（core inferSeverity に一致）
  // ------------------
  return 'high';
}

function stripCityPrefix(district: string, cityName: string): string {
  if (
    cityName !== '' &&
    district.startsWith(cityName) &&
    district.length > cityName.length
  ) {
    return district.slice(cityName.length);
  }
  return district;
}

/* ================================================================== */
/*
 * ------------------
 * evac-portal: 公式都道府県ポータル（6県）
 * ------------------
 */
/* ================================================================== */

interface EvacListEntry {
  cityName: string;
  status: 'issued' | 'lifted';
  // ------------------
  // JST "2026/11/05 08:00"
  // ------------------
  announcedAt: string;
  headline: string;
  detailPath: string;
}

const ANNOUNCE_RE =
  /^((?:\[[^\]]*\]\s*|]*】\s*)*)(.+?)\s*避難情報\s*(発令|解除)\s*[:：]\s*(.*)$/;

function parseAnnouncementText(
  text: string,
): {cityName: string; status: 'issued' | 'lifted'; headline: string} | null {
  const flat = normalizeDigits(text).replace(/\s+/g, ' ').trim();
  const m = flat.match(ANNOUNCE_RE);
  if (!m) return null;
  const cancelled = m[1]!.includes('取消');
  const verbIssued = m[3] === '発令';
  return {
    cityName: m[2]!.trim(),
    // ------------------
    // 発令×取消なし / 解除×取消あり → issued。それ以外は lifted。
    // ------------------
    status: verbIssued !== cancelled ? 'issued' : 'lifted',
    headline: m[4]!.trim(),
  };
}

const SALESFORCE_LIST_RE =
  /<dl><a href="([^"]*Detail_Hinan[^"]*)"[^>]*>\s*<dt>.*?<\/dt>\s*<dd><p class="day">\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*<\/p><p>([\s\S]*?)<\/p><\/dd><\/a>\s*<\/dl>/g;

/**
 * ------------------
 * Salesforce 共通リスト（群馬／千葉／神奈川／長野）。
 * ------------------
 */
function parseSalesforceHistoryList(html: string): EvacListEntry[] {
  const decoded = decodeHtmlEntities(html);
  const entries: EvacListEntry[] = [];
  for (const m of decoded.matchAll(SALESFORCE_LIST_RE)) {
    const parsed = parseAnnouncementText(htmlToText(m[3]!));
    if (!parsed) continue;
    entries.push({
      cityName: parsed.cityName,
      status: parsed.status,
      announcedAt: m[2]!,
      headline: parsed.headline,
      detailPath: m[1]!,
    });
  }
  // ----------------------------------------------------------------
  // 構造ガード。エントリがなく「発表なし」マーカー（nullResult）も
  // ない場合は形式が変わったことを意味する。全て問題なしと読まない。
  // ----------------------------------------------------------------
  if (entries.length === 0 && !decoded.includes('nullResult')) {
    throw new SourceFormatError(
      '避難情報（Salesforce） の一覧ページの形式を認識できませんでした',
    );
  }
  return entries;
}

const MIYAGI_LIST_RE =
  /<span class="ann_date">\s*([0-9]{4})年([0-9]{2})月([0-9]{2})日 ([0-9]{2})時([0-9]{2})分\s*<\/span>\s*<\/p>\s*<a href="([^"]*EvaInfoDetails[^"]*)"[^>]*>([\s\S]*?)<\/a>/g;

function parseMiyagiHistoryList(html: string): EvacListEntry[] {
  const decoded = decodeHtmlEntities(html);
  const entries: EvacListEntry[] = [];
  for (const m of decoded.matchAll(MIYAGI_LIST_RE)) {
    const parsed = parseAnnouncementText(htmlToText(m[7]!));
    if (!parsed) continue;
    entries.push({
      cityName: parsed.cityName,
      status: parsed.status,
      announcedAt: `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}`,
      headline: parsed.headline,
      detailPath: m[6]!,
    });
  }
  if (entries.length === 0) {
    if (decoded.includes('ann_date') || decoded.includes('EvaInfoDetails')) {
      throw new SourceFormatError(
        '避難情報（宮城県） の一覧ページの形式を認識できませんでした',
      );
    }
    if (
      !decoded.includes('PUB_VF_PageTemplate') &&
      !decoded.includes('HinanList')
    ) {
      throw new SourceFormatError(
        '避難情報（宮城県） の一覧ページの形式を認識できませんでした',
      );
    }
  }
  return entries;
}

/**
 * ------------------
 * 市区町村ごとに最新発表のみを保持する。
 * ------------------
 */
function collapseLatestByCity(entries: EvacListEntry[]): EvacListEntry[] {
  const byCity = new Map<string, EvacListEntry>();
  for (const e of entries) {
    const cur = byCity.get(e.cityName);
    if (!cur || e.announcedAt > cur.announcedAt) byCity.set(e.cityName, e);
  }
  return [...byCity.values()];
}

/*
 * ------------------
 * 詳細ページ
 * ------------------
 */

interface EvacDistrict {
  name: string;
  category: string;
  level: number | null;
  status: 'issued' | 'lifted';
  issuedAt: string | null;
  households: number | null;
  people: number | null;
}

interface EvacDetail {
  cityName: string;
  headline: string;
  announcedAt: string | null;
  districts: EvacDistrict[];
  totalHouseholds: number | null;
  totalPeople: number | null;
}

const DETAIL_A_H2_RE =
  /<h2>\s*([^<]*?)\s*避難情報\s*(?:発令|解除)\s*[:：]\s*(.*?)\s*\(\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*発表\s*\)\s*<\/h2>/;
const DETAIL_A_ROW_RE =
  /^(.+?)[:：](緊急安全確保|避難指示|高齢者等避難|避難準備・高齢者等避難開始|避難準備|避難勧告)\s*(?:（?警戒レベル\s*([0-9]+)）?)?\s*(発令|解除)\s*\(\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*\)\s*対象世帯数[:：]\s*([0-9,]+|－|-)(?:世帯)?\s+対象人数[:：]\s*([0-9,]+|－|-)(?:人)?\s*$/;

/**
 * ------------------
 * 詳細 A。群馬／千葉／神奈川の本文形式。
 * ------------------
 */
function parseEvacDetailA(html: string): EvacDetail | null {
  const decoded = decodeHtmlEntities(html);
  const h2 = decoded.match(DETAIL_A_H2_RE);
  if (!h2) return null;
  const cityName = h2[1]!.trim();
  const headline = h2[2]!.trim();
  const announcedAt = h2[3]!;
  const afterH2 = decoded.slice(h2.index! + h2[0].length);
  const marks = [
    afterH2.indexOf('<span id="j_id0:PUB_VF_PageTemplate:j_id3'),
    afterH2.indexOf('<div id="footer'),
  ].filter(n => n >= 0);
  const blockEnd = marks.length
    ? Math.min(...marks)
    : Math.min(afterH2.length, 30000);
  const bodyBlocks = [
    ...afterH2.slice(0, blockEnd).matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g),
  ].map(m => m[1]!);
  if (bodyBlocks.length === 0) {
    return {
      cityName,
      headline,
      announcedAt,
      districts: [],
      totalHouseholds: null,
      totalPeople: null,
    };
  }
  const segments: string[] = [];
  for (const block of bodyBlocks) {
    for (const seg of block.split(/<br\s*\/?>/i)) {
      segments.push(
        seg
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ')
          .trim(),
      );
    }
  }
  const districts: EvacDistrict[] = [];
  let totalHouseholds: number | null = null;
  let totalPeople: number | null = null;
  for (const rawLine of segments) {
    const line = normalizeDigits(rawLine);
    if (line === '') continue;
    const totalH = line.match(/^対象世帯数\s+([0-9,]+)$/);
    if (totalH) {
      totalHouseholds = parseCount(totalH[1]);
      continue;
    }
    const totalP = line.match(/^対象人数\s+([0-9,]+)$/);
    if (totalP) {
      totalPeople = parseCount(totalP[1]);
      continue;
    }
    const m = line.match(DETAIL_A_ROW_RE);
    if (!m) continue;
    const category = m[2]!;
    const explicit = m[3] ? parseInt(m[3], 10) : null;
    districts.push({
      name: stripCityPrefix(m[1]!.trim(), cityName),
      category,
      level: explicit ?? evacLevelFromCategory(category),
      status: m[4] === '解除' ? 'lifted' : 'issued',
      issuedAt: m[5]!,
      households: parseCount(m[6]),
      people: parseCount(m[7]),
    });
  }
  return {
    cityName,
    headline,
    announcedAt,
    districts,
    totalHouseholds,
    totalPeople,
  };
}

const DETAIL_B_H3_RE =
  /<h3>\s*([^<]*?)\s*避難情報\s*(?:発令|解除)\s*[:：]\s*(.*?)\s*<br\s*\/?>\s*\(\s*([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})\s*発表\s*\)\s*<\/h3>/;

/**
 * ------------------
 * 詳細 B。宮城。
 * ------------------
 */
function parseEvacDetailB(html: string): EvacDetail | null {
  const decoded = decodeHtmlEntities(html);
  const h3 = decoded.match(DETAIL_B_H3_RE);
  if (!h3) return null;
  const cityName = h3[1]!.trim();
  const districts: EvacDistrict[] = [];
  for (const block of decoded.matchAll(
    /<dl class="table1[^"]*">([\s\S]*?)<\/dl>/g,
  )) {
    const inner = block[1]!;
    const dt = inner.match(/<dt[^>]*>([\s\S]*?)<\/dt>/);
    if (!dt) continue;
    const small = dt[1]!.match(
      /<span[^>]*>([^<]*?)\s+(発令|解除)\s*<\/span>\s*([0-9]{4})年([0-9]{2})月([0-9]{2})日 ([0-9]{2})時([0-9]{2})分/,
    );
    if (!small) continue;
    const category = small[1]!.trim();
    let nameHtml = dt[1]!.replace(
      /<span class="tag[^"]*"[^>]*>[\s\S]*?<\/span>/,
      '',
    );
    nameHtml = nameHtml.replace(/<small>[\s\S]*?<\/small>/, '');
    const nameText = htmlToText(nameHtml).replace(/\s+/g, ' ').trim();
    const ddText = htmlToText(inner);
    const households = ddText.match(/対象世帯数\s*(\S+?)世帯/);
    const people = ddText.match(/対象人数\s*(\S+?)人/);
    districts.push({
      name: stripCityPrefix(nameText, cityName),
      category,
      level: evacLevelFromCategory(category),
      status: small[2] === '解除' ? 'lifted' : 'issued',
      issuedAt: `${small[3]}/${small[4]}/${small[5]} ${small[6]}:${small[7]}`,
      households: parseCount(households?.[1]),
      people: parseCount(people?.[1]),
    });
  }
  const totalsText = htmlToText(decoded);
  const totalH = totalsText.match(/総対象世帯数\s*([0-9,]+)世帯/);
  const totalP = totalsText.match(/総対象人数\s*([0-9,]+)人/);
  return {
    cityName,
    headline: h3[2]!.trim(),
    announcedAt: h3[3]!,
    districts,
    totalHouseholds: parseCount(totalH?.[1]),
    totalPeople: parseCount(totalP?.[1]),
  };
}

/**
 * ------------------
 * 詳細 C。長野の表形式。
 * ------------------
 */
function parseEvacDetailC(html: string): EvacDetail | null {
  const decoded = decodeHtmlEntities(html);
  const h2 = decoded.match(
    /<h2>避難情報\(([0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2})発表\)<\/h2>/,
  );
  if (!h2) return null;
  const announcedAt = h2[1]!;
  const pStart = decoded.indexOf('<p', h2.index!);
  const pEnd = pStart >= 0 ? decoded.indexOf('</p>', pStart) : -1;
  if (pStart < 0 || pEnd < 0) return null;
  const pText = htmlToText(decoded.slice(pStart, pEnd));
  let cityName = '';
  let headline = '';
  for (const rawLine of pText.split('\n')) {
    const parsed = parseAnnouncementText(rawLine);
    if (parsed) {
      cityName = parsed.cityName;
      headline = parsed.headline;
      break;
    }
  }
  if (cityName === '') return null;
  const districts: EvacDistrict[] = [];
  const table = decoded.match(
    /<table class="listViewTable">([\s\S]*?)<\/table>/,
  );
  if (table) {
    for (const row of table[1]!.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row[1]!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c =>
        normalizeDigits(htmlToText(c[1]!)).trim(),
      );
      if (cells.length < 6) continue;
      const [name, category, statusText, at, households, people] = cells as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      if (name === '' || category === '') continue;
      districts.push({
        name: stripCityPrefix(name, cityName),
        category,
        level: evacLevelFromCategory(category),
        status: statusText === '解除' ? 'lifted' : 'issued',
        issuedAt: /^[0-9]{4}\/[0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2}$/.test(at)
          ? at
          : null,
        households: parseCount(households.replace(/世帯$/, '')),
        people: parseCount(people.replace(/人$/, '')),
      });
    }
  }
  return {
    cityName,
    headline,
    announcedAt,
    districts,
    totalHouseholds: null,
    totalPeople: null,
  };
}

/*
 * ------------------
 * 埼玉（JSON 表示）
 * ------------------
 */

interface SaitamaIssuance {
  cityCode6: string;
  cityName: string | null;
  // ------------------
  // 発令 / 発令、一部解除 / 解除 / ""
  // ------------------
  segment: string;
  // ------------------
  // 正規化済み JST "YYYY/MM/DD HH:MM"
  // ------------------
  issuedAt: string | null;
}

function normalizeSaitamaDatetime(raw: string): string | null {
  const t = normalizeDigits(raw).trim();
  const m =
    t.match(/^([0-9]{4})\/([0-9]{2})\/([0-9]{2})[ T]([0-9]{2}):([0-9]{2})/) ??
    t.match(/^([0-9]{4})年([0-9]{2})月([0-9]{2})日\s*([0-9]{2})時([0-9]{2})分/);
  if (m) return `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}`;
  const parsed = Date.parse(t);
  if (!Number.isNaN(parsed)) {
    const jst = new Date(parsed + 9 * 3600_000);
    const p = (n: number) => String(n).padStart(2, '0');
    return (
      `${jst.getUTCFullYear()}/${p(jst.getUTCMonth() + 1)}/${p(jst.getUTCDate())} ` +
      `${p(jst.getUTCHours())}:${p(jst.getUTCMinutes())}`
    );
  }
  return null;
}

function parseSaitamaAreaJson(text: string): SaitamaIssuance[] {
  const data: unknown = parseJson(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new SourceFormatError(
      '避難情報（埼玉県） の JSON の形式を認識できませんでした',
    );
  }
  const doc = data as Obj;
  if (!('EvacuationInfo' in doc)) {
    // ------------------
    // 正当なゼロは正確に {}。それ以外は形式変更である。
    // ------------------
    if (Object.keys(doc).length > 0) {
      throw new SourceFormatError(
        '避難情報（埼玉県） の JSON に EvacuationInfo がありません（形式変更の疑いがあります）',
      );
    }
    return [];
  }
  const list = doc.EvacuationInfo;
  if (!Array.isArray(list)) {
    throw new SourceFormatError(
      '避難情報（埼玉県） の JSON の EvacuationInfo が配列ではありません（形式変更の疑いがあります）',
    );
  }
  const out: SaitamaIssuance[] = [];
  for (const item of list) {
    const rec = obj(item);
    const issueInfo = obj(rec.IssueInfo);
    const municipality = obj(issueInfo.municipality);
    const process = obj(rec.process);
    const code = typeof municipality.code === 'string' ? municipality.code : '';
    if (code === '') continue;
    out.push({
      cityCode6: code,
      cityName:
        typeof municipality.name === 'string' ? municipality.name : null,
      segment: typeof process.segment === 'string' ? process.segment : '',
      issuedAt:
        typeof process.IssueDatetime === 'string'
          ? normalizeSaitamaDatetime(process.IssueDatetime)
          : null,
    });
  }
  return out;
}

/*
 * ------------------
 * 都道府県設定とクロール
 * ------------------
 */

interface EvacPrefConfig {
  slug: string;
  prefCode: string;
  prefName: string;
  baseUrl: string;
  listKind: 'salesforce-history' | 'miyagi-history' | 'saitama-json';
  detailKind: 'A' | 'B' | 'C' | null;
}

const EVAC_PREFECTURES: EvacPrefConfig[] = [
  {
    slug: 'miyagi',
    prefCode: '04',
    prefName: '宮城県',
    baseUrl: 'https://miyagi-bousai.my.salesforce-sites.com',
    listKind: 'miyagi-history',
    detailKind: 'B',
  },
  {
    slug: 'gunma',
    prefCode: '10',
    prefName: '群馬県',
    baseUrl: 'https://pref-gunma-bousai.my.salesforce-sites.com',
    listKind: 'salesforce-history',
    detailKind: 'A',
  },
  {
    slug: 'saitama',
    prefCode: '11',
    prefName: '埼玉県',
    baseUrl: 'https://www.pref.saitama.lg.jp',
    listKind: 'saitama-json',
    detailKind: null,
  },
  {
    slug: 'chiba',
    prefCode: '12',
    prefName: '千葉県',
    baseUrl: 'https://www.bousai.pref.chiba.lg.jp',
    listKind: 'salesforce-history',
    detailKind: 'A',
  },
  {
    slug: 'kanagawa',
    prefCode: '14',
    prefName: '神奈川県',
    baseUrl: 'https://www.bousai.pref.kanagawa.jp',
    listKind: 'salesforce-history',
    detailKind: 'A',
  },
  {
    slug: 'nagano',
    prefCode: '20',
    prefName: '長野県',
    baseUrl: 'https://nagano-pref-bousai.my.salesforce-sites.com',
    listKind: 'salesforce-history',
    detailKind: 'C',
  },
];

const SAITAMA_AREAS = [
  'saitama',
  'nanbu',
  'nanseibu',
  'tobu',
  'kenou',
  'kawagoehiki',
  'seibu',
  'tone',
  'hokubu',
  'chichibu',
];

// ------------------------------------------------------------------
// 埼玉の市区町村コード（6桁）-> 名前。JSON 表示が名前を省略する
// 場合用（県ポータルの63市区町村リスト由来）。
// ------------------------------------------------------------------
const SAITAMA_CITY_NAMES: Record<string, string> = {
  '111007': 'さいたま市',
  '112011': '川越市',
  '112020': '熊谷市',
  '112038': '川口市',
  '112062': '行田市',
  '112071': '秩父市',
  '112089': '所沢市',
  '112097': '飯能市',
  '112101': '加須市',
  '112119': '本庄市',
  '112127': '東松山市',
  '112143': '春日部市',
  '112151': '狭山市',
  '112160': '羽生市',
  '112178': '鴻巣市',
  '112186': '深谷市',
  '112194': '上尾市',
  '112216': '草加市',
  '112224': '越谷市',
  '112232': '蕨市',
  '112241': '戸田市',
  '112259': '入間市',
  '112275': '朝霞市',
  '112283': '志木市',
  '112291': '和光市',
  '112305': '新座市',
  '112313': '桶川市',
  '112321': '久喜市',
  '112330': '北本市',
  '112348': '八潮市',
  '112356': '富士見市',
  '112372': '三郷市',
  '112381': '蓮田市',
  '112399': '坂戸市',
  '112402': '幸手市',
  '112411': '鶴ヶ島市',
  '112429': '日高市',
  '112437': '吉川市',
  '112453': 'ふじみ野市',
  '112461': '白岡市',
  '113018': '伊奈町',
  '113247': '三芳町',
  '113263': '毛呂山町',
  '113271': '越生町',
  '113417': '滑川町',
  '113425': '嵐山町',
  '113433': '小川町',
  '113468': '川島町',
  '113476': '吉見町',
  '113484': '鳩山町',
  '113492': 'ときがわ町',
  '113611': '横瀬町',
  '113620': '皆野町',
  '113638': '長瀞町',
  '113654': '小鹿野町',
  '113697': '東秩父村',
  '113816': '美里町',
  '113832': '神川町',
  '113859': '上里町',
  '114081': '寄居町',
  '114421': '宮代町',
  '114642': '杉戸町',
  '114651': '松伏町',
};

const DETAIL_PARSERS = {
  A: parseEvacDetailA,
  B: parseEvacDetailB,
  C: parseEvacDetailC,
};

// ------------------------------------------------------------------
// 詳細ページは発表ごとで、現在の間は不変。(url, announcedAt) で
// 30分キャッシュし、毎ポーリングの再取得を避ける。
// ------------------------------------------------------------------
const DETAIL_CACHE_TTL_MS = 1800_000;
const detailCache = new BoundedCache<{storedAt: number; text: string}>(512);

function detailCacheGet(
  url: string,
  announcedAt: string,
  nowMs: number,
): string | null {
  const key = `${url}\n${announcedAt}`;
  const ent = detailCache.get(key);
  if (!ent) return null;
  if (nowMs - ent.storedAt > DETAIL_CACHE_TTL_MS) {
    detailCache.delete(key);
    return null;
  }
  return ent.text;
}

function detailCachePut(
  url: string,
  announcedAt: string,
  text: string,
  nowMs: number,
): void {
  // ------------------
  // 巨大な詳細ページを512件保持しない。
  // ------------------
  if (text.length > 2_000_000) return;
  detailCache.set(`${url}\n${announcedAt}`, {storedAt: nowMs, text});
}

/**
 * ------------------------------------------------------------------
 * 詳細リンクは都道府県ポータルと同一オリジンだけを許可する。
 * 一覧 HTML 由来の絶対 URL や //evil 形式で外部へ誘導されない。
 * ------------------------------------------------------------------
 */
function resolveDetailUrl(
  pref: EvacPrefConfig,
  detailPath: string,
): string | null {
  try {
    const url = new URL(detailPath, pref.baseUrl);
    return url.origin === new URL(pref.baseUrl).origin ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * ------------------
 * 年度（4月開始）。4月には前年度も取得する。
 * ------------------
 */
function salesforceListYears(jst: Date): number[] {
  const fy =
    jst.getUTCMonth() + 1 >= 4
      ? jst.getUTCFullYear()
      : jst.getUTCFullYear() - 1;
  return jst.getUTCMonth() + 1 === 4 ? [fy, fy - 1] : [fy];
}

function miyagiListYears(jst: Date): number[] {
  return jst.getUTCMonth() + 1 === 1
    ? [jst.getUTCFullYear(), jst.getUTCFullYear() - 1]
    : [jst.getUTCFullYear()];
}

function evacListUrls(pref: EvacPrefConfig, now: Date): string[] {
  const jst = new Date(now.getTime() + 9 * 3600_000);
  if (pref.listKind === 'miyagi-history') {
    return miyagiListYears(jst).map(
      y =>
        `${pref.baseUrl}/P_PUB_VF_HinanList?searchyear=${y}&kind=hinankankoku`,
    );
  }
  return salesforceListYears(jst).map(
    fy => `${pref.baseUrl}/K_PUB_VF_HinanKankokuList?searchyear=${fy}`,
  );
}

function parseEvacList(pref: EvacPrefConfig, html: string): EvacListEntry[] {
  return pref.listKind === 'miyagi-history'
    ? parseMiyagiHistoryList(html)
    : parseSalesforceHistoryList(html);
}

type EvacPrefPages =
  | {status: 'ok'; lists: string[]; details: Record<string, string>}
  | {status: 'ok'; areas: Record<string, string>}
  | {status: 'error'; error: string};

async function fetchEvacPrefecture(
  ctx: FetchContext,
  pref: EvacPrefConfig,
): Promise<EvacPrefPages> {
  if (pref.listKind === 'saitama-json') {
    // ------------------
    // 全10地域が成功しなければならない。部分集合では市を誤って解除し得る。
    // ------------------
    const bodies = await mapLimit(
      SAITAMA_AREAS,
      5,
      async area =>
        (
          await fetchText(
            ctx,
            `${pref.baseUrl}/json-files/bousai_view/evacuation_${area}_area.json`,
          )
        ).body,
    );
    const areas: Record<string, string> = {};
    SAITAMA_AREAS.forEach((area, i) => {
      areas[area] = bodies[i]!;
    });
    return {status: 'ok', areas};
  }
  const lists = await mapLimit(
    evacListUrls(pref, ctx.now),
    2,
    async url => (await fetchText(ctx, url)).body,
  );
  const entries = lists.flatMap(html => parseEvacList(pref, html));
  const details: Record<string, string> = {};
  if (pref.detailKind !== null) {
    const targets = collapseLatestByCity(entries)
      .filter(entry => entry.status === 'issued')
      .slice(0, 200);
    await mapLimit(targets, 4, async entry => {
      const url = resolveDetailUrl(pref, entry.detailPath);
      if (!url || url in details) return;
      const cached = detailCacheGet(url, entry.announcedAt, ctx.now.getTime());
      if (cached !== null) {
        details[url] = cached;
        return;
      }
      try {
        const text = (await fetchText(ctx, url)).body;
        detailCachePut(url, entry.announcedAt, text, ctx.now.getTime());
        details[url] = text;
      } catch {
        // ------------------
        // 詳細失敗時はリストのみの情報にフォールバックし、決して "lifted" にしない。
        // ------------------
      }
    });
  }
  return {status: 'ok', lists, details};
}

function announcedIso(announcedAt: string | null): string | null {
  if (!announcedAt) return null;
  const m = announcedAt.match(
    /^([0-9]{4})\/([0-9]{2})\/([0-9]{2}) ([0-9]{2}):([0-9]{2})$/,
  );
  return m ? jstIsoOrNull(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!) : null;
}

function evacPortalItem(
  pref: EvacPrefConfig,
  cityName: string,
  maxLevel: number | null,
  headline: string,
  announcedAt: string | null,
  districts: EvacDistrict[],
  totalHouseholds: number | null,
  totalPeople: number | null,
  sourceUrl: string,
): EventInput {
  cityName = capText(cityName, 100);
  headline = capText(headline, 300);
  maxLevel =
    maxLevel !== null && maxLevel >= 1 && maxLevel <= 5 ? maxLevel : null;
  totalHouseholds =
    totalHouseholds !== null && totalHouseholds >= 0 ? totalHouseholds : null;
  totalPeople = totalPeople !== null && totalPeople >= 0 ? totalPeople : null;
  districts = districts.slice(0, 500);
  const bodyParts = [
    `${pref.prefName}${cityName}に避難情報が発表されています。`,
    headline ? `${headline}。` : '',
    districts.length ? `対象地区は${districts.length}地区です。` : '',
    totalHouseholds !== null
      ? `対象は${totalHouseholds.toLocaleString('ja-JP')}世帯` +
        (totalPeople !== null
          ? `・${totalPeople.toLocaleString('ja-JP')}人`
          : '') +
        'です。'
      : '',
    '自治体の発表を確認し、危険な場所から避難してください。',
  ];
  return {
    sourceId: 'evac-portal',
    // ----------------------------------------------------------
    // 都道府県＋市ごとに安定。レベル／発表の変更は同じ発令の更新で、
    // 都道府県リストにない市は解除されたものとする（active set）。
    // ----------------------------------------------------------
    externalId: `evac-portal-${pref.prefCode}-${cityName}`,
    kind: 'evacuation',
    title:
      maxLevel !== null
        ? `避難情報 ${cityName} レベル${maxLevel}`
        : `避難情報 ${cityName}`,
    body: bodyParts.join(''),
    region: cityName,
    severity: evacSeverity(maxLevel),
    occurredAt: announcedIso(announcedAt),
    metadata: {
      prefecture: pref.prefName,
      prefectureCode: pref.prefCode,
      city: cityName,
      level: maxLevel,
      headline,
      districts: districts
        .filter(d => d.status === 'issued')
        .map(d => ({
          name: capText(d.name, 100),
          category: capText(d.category, 50),
          level:
            d.level !== null && d.level >= 1 && d.level <= 5 ? d.level : null,
        })),
      totalHouseholds,
      totalPeople,
      sourceUrl,
      official: true,
      scopeKey: `pref:${pref.prefCode}`,
    },
  };
}

function itemsForSalesforcePref(
  pref: EvacPrefConfig,
  pages: Obj,
): EventInput[] {
  const entries = arr(pages.lists).flatMap(html =>
    parseEvacList(pref, strOr(html)),
  );
  const details = obj(pages.details);
  const items: EventInput[] = [];
  for (const entry of collapseLatestByCity(entries).slice(0, 500)) {
    if (entry.status !== 'issued') continue;
    const detailUrl = resolveDetailUrl(pref, entry.detailPath) ?? pref.baseUrl;
    const html = details[detailUrl];
    const detail =
      typeof html === 'string' && pref.detailKind !== null
        ? DETAIL_PARSERS[pref.detailKind](html)
        : null;
    const districts = detail?.districts ?? [];
    const issuedLevels = districts
      .filter(d => d.status === 'issued' && d.level !== null)
      .map(d => d.level!);
    items.push(
      evacPortalItem(
        pref,
        entry.cityName,
        issuedLevels.length ? Math.max(...issuedLevels) : null,
        detail?.headline || entry.headline,
        detail?.announcedAt ?? entry.announcedAt,
        districts,
        detail?.totalHouseholds ?? null,
        detail?.totalPeople ?? null,
        detailUrl,
      ),
    );
  }
  return items;
}

function itemsForSaitama(pref: EvacPrefConfig, pages: Obj): EventInput[] {
  const latestByCity = new Map<string, SaitamaIssuance>();
  for (const text of Object.values(obj(pages.areas)).slice(0, 10)) {
    for (const iss of parseSaitamaAreaJson(strOr(text))) {
      const cur = latestByCity.get(iss.cityCode6);
      if (!cur || (iss.issuedAt ?? '') >= (cur.issuedAt ?? '')) {
        latestByCity.set(iss.cityCode6, iss);
      }
    }
  }
  const items: EventInput[] = [];
  for (const [code6, latest] of latestByCity) {
    if (latest.segment !== '発令' && latest.segment !== '発令、一部解除')
      continue;
    const cityName = latest.cityName ?? SAITAMA_CITY_NAMES[code6] ?? code6;
    // ------------------
    // 埼玉の JSON 表示には警戒レベルがない。なしで記録する。
    // ------------------
    items.push(
      evacPortalItem(
        pref,
        cityName,
        null,
        '',
        latest.issuedAt,
        [],
        null,
        null,
        `${pref.baseUrl}/theme/anzen/index.html`,
      ),
    );
  }
  return items;
}

/**
 * ------------------------------------------------------------------
 * 機械可読な現在状態を持つ6県（宮城、群馬、埼玉、千葉、神奈川、
 * 長野）の公式都道府県避難ポータル。避難所開設のみは発令ではない
 * ため除外する。残り41都道府県は evac-yahoo の担当である。
 * ------------------------------------------------------------------
 */
export const evacPortalAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'evac-portal',
  pollIntervalSec: 300,
  requiresCredential: false,
  async fetch(ctx): Promise<RawPayload> {
    const prefectures: Record<string, EvacPrefPages> = {};
    let firstError: Error | null = null;
    await mapLimit(EVAC_PREFECTURES, 3, async pref => {
      try {
        prefectures[pref.slug] = await fetchEvacPrefecture(ctx, pref);
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        firstError ??= e;
        prefectures[pref.slug] = {
          status: 'error',
          error: safeErrorText(e),
        };
      }
    });
    if (Object.values(prefectures).every(p => p.status !== 'ok')) {
      throw (
        firstError ??
        new SourceFormatError(
          '避難情報（公式ポータル） を1県も取得できませんでした',
        )
      );
    }
    return {
      body: JSON.stringify({prefectures}),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    return parseEvacPortal(raw).items;
  },
  parseActiveSet(raw) {
    // -------------------------------------------------------------
    // coverage は実際に解析できた都道府県ごと。取得または解析に
    // 失敗した都道府県がその市を閉じることは決してない。
    // -------------------------------------------------------------
    const {items, scopes, partialErrors} = parseEvacPortal(raw);
    return {
      events: items,
      coverage: {
        scopes,
        complete: scopes.length === EVAC_PREFECTURES.length,
        ...(partialErrors.length ? {partialErrors} : {}),
      },
    };
  },
});

function parseEvacPortal(raw: string): {
  items: EventInput[];
  scopes: string[];
  partialErrors: string[];
} {
  const bundle = obj(parseJson(raw));
  const pagesBySlug = obj(bundle.prefectures);
  const items: EventInput[] = [];
  const scopes: string[] = [];
  const partialErrors: string[] = [];
  for (const pref of EVAC_PREFECTURES) {
    const pages = obj(pagesBySlug[pref.slug]);
    if (pages.status !== 'ok') {
      partialErrors.push(
        `${pref.prefName}: ${safeErrorText(strOr(pages.error, '取得失敗'))}`,
      );
      continue;
    }
    try {
      items.push(
        ...(pref.listKind === 'saitama-json'
          ? itemsForSaitama(pref, pages)
          : itemsForSalesforcePref(pref, pages)),
      );
      scopes.push(`pref:${pref.prefCode}`);
    } catch (err) {
      if (err instanceof SourceFormatError) {
        partialErrors.push(`${pref.prefName}: ${safeErrorText(err)}`);
        // ------------------
        // この都道府県を除外する
        // ------------------
        continue;
      }
      throw err;
    }
  }
  if (scopes.length === 0) {
    throw new SourceFormatError(
      '避難情報（公式ポータル） の全県の形式を認識できませんでした',
    );
  }
  return {items, scopes, partialErrors};
}

/* ================================================================== */
/*
 * ------------------
 * evac-yahoo: Yahoo!天気・災害フォールバック（41都道府県）
 * ------------------
 */
/* ================================================================== */

// ------------------------------------------------------------------
// NOTE: Yahoo!天気・災害の内容には再配布ライセンスも完全性の保証も
// ない。このアダプタは opt-in のまま（既定で無効）にしなければ
// ならない。有効化は既定ではなく運用者の判断である。
// ------------------------------------------------------------------
const YAHOO_EVAC_BASE = 'https://crisis.yahoo.co.jp/evacuation';
// ------------------
// evac-portal がカバーする都道府県は除外する（公式ソースが優先）。
// ------------------
const YAHOO_EVAC_EXCLUDED = new Set(['04', '10', '11', '12', '14', '20']);

const YAHOO_ANCHOR_RE =
  /<a href="\/evacuation\/[0-9]{2}\/[0-9]{5}\/"[^>]*>([\s\S]*?)<\/a>/g;
const YAHOO_AREA_RE = /<span class="area">([^<]+)<\/span>/;
const YAHOO_BADGE_RE = /<span[^>]*>([^<>]+)<\/span>/g;

/**
 * ------------------
 * Yahoo!天気・災害の避難情報アダプタ。公式ポータル対象外の県が対象。
 * ------------------
 */
export const evacYahooAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'evac-yahoo',
  pollIntervalSec: 300,
  requiresCredential: false,
  async fetch(ctx): Promise<RawPayload> {
    const prefCodes = Array.from({length: 47}, (_, i) =>
      String(i + 1).padStart(2, '0'),
    ).filter(c => !YAHOO_EVAC_EXCLUDED.has(c));
    const results = await mapLimitSettled(prefCodes, 4, async code => {
      const {body} = await fetchText(ctx, `${YAHOO_EVAC_BASE}/${code}/`);
      return {prefCode: code, html: decodeHtmlEntities(body)};
    });
    const pages = results.filter(
      (r): r is {prefCode: string; html: string} => !(r instanceof Error),
    );
    if (pages.length === 0) {
      throw new SourceFormatError(
        'Yahoo!天気・災害の避難情報ページを1県も取得できませんでした',
      );
    }
    const failed = prefCodes.filter((_, i) => results[i] instanceof Error);
    return {
      body: JSON.stringify({
        pages,
        ...(failed.length
          ? {
              partialErrors: [
                `避難情報ページ ${failed.length}県を取得できませんでした`,
              ],
            }
          : {}),
      }),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    return parseEvacYahoo(raw).items;
  },
  parseActiveSet(raw) {
    // -------------------------------------------------------------
    // coverage は実際に読めた都道府県ページごと（明示的な空マーカー、
    // または読み取り可能なアンカーのあるリスト）。取得に失敗した
    // ページや読み取り不能になったページがその市を閉じることはない。
    // -------------------------------------------------------------
    const {items, scopes, partialErrors} = parseEvacYahoo(raw);
    return {
      events: items,
      coverage: {
        scopes,
        complete: scopes.length === 47 - YAHOO_EVAC_EXCLUDED.size,
        ...(partialErrors.length ? {partialErrors} : {}),
      },
    };
  },
});

function parseEvacYahoo(raw: string): {
  items: EventInput[];
  scopes: string[];
  partialErrors: string[];
} {
  const data = obj(parseJson(raw));
  const items: EventInput[] = [];
  const scopes: string[] = [];
  const partialErrors: string[] = arr(data.partialErrors).filter(
    (e): e is string => typeof e === 'string',
  );
  const seenPrefs = new Set<string>();
  let recognized = 0;
  for (const pageRaw of arr(data.pages).slice(0, 47)) {
    const page = obj(pageRaw);
    const html = strOr(page.html);
    const prefCode = strOr(page.prefCode);
    // ------------------
    // 対象外・未知の都道府県コードでスコープを偽装させない。
    // ------------------
    if (
      !prefectureNameByCode(prefCode) ||
      YAHOO_EVAC_EXCLUDED.has(prefCode) ||
      seenPrefs.has(prefCode)
    ) {
      continue;
    }
    seenPrefs.add(prefCode);
    const hasList = html.includes('id="citylist"');
    const hasEmpty = html.includes('現在、避難情報はありません');
    if (!hasList && !hasEmpty) {
      partialErrors.push(`${prefCode}: ページ形式を認識できませんでした`);
      // ------------------
      // 認識不可。除外し、決して「全て問題なし」にしない
      // ------------------
      continue;
    }
    recognized++;
    if (!hasList) {
      scopes.push(`pref:${prefCode}`);
      continue;
    }
    const byCity = new Map<
      string,
      {badges: string[]; maxLevel: number | null}
    >();
    let anchors = 0;
    for (const m of [...html.matchAll(YAHOO_ANCHOR_RE)].slice(0, 2000)) {
      const inner = m[1]!;
      const area = inner.match(YAHOO_AREA_RE);
      if (!area) continue;
      anchors++;
      const city = capText(area[1]!.trim(), 100);
      const badges: string[] = [];
      for (const b of inner.matchAll(YAHOO_BADGE_RE)) {
        const label = capText(b[1]!.trim(), 50);
        if (
          label &&
          label !== city &&
          !badges.includes(label) &&
          badges.length < 20
        )
          badges.push(label);
      }
      const levels = badges
        .map(evacLevelFromCategory)
        .filter((l): l is number => l !== null);
      const maxLevel = levels.length ? Math.max(...levels) : null;
      const cur = byCity.get(city) ?? {badges: [], maxLevel: null};
      for (const b of badges) if (!cur.badges.includes(b)) cur.badges.push(b);
      if (maxLevel !== null)
        cur.maxLevel = Math.max(cur.maxLevel ?? 0, maxLevel);
      byCity.set(city, cur);
    }
    if (anchors === 0) {
      partialErrors.push(`${prefCode}: 市リストを読み取れませんでした`);
      // ------------------
      // リストはあるが読み取り不能。形式変更が疑われる
      // ------------------
      continue;
    }
    scopes.push(`pref:${prefCode}`);
    for (const [city, info] of byCity) {
      // ------------------
      // 避難所開設のみ。発令ではない
      // ------------------
      if (info.maxLevel === null) continue;
      items.push({
        sourceId: 'evac-yahoo',
        // ---------------------------------------------------------
        // 都道府県＋市ごとに安定。レベル変更は更新し、認識できた
        // 都道府県ページからの不在は解除を意味する。
        // ---------------------------------------------------------
        externalId: `evac-yahoo-${prefCode}-${city}`,
        kind: 'evacuation',
        title: `避難情報 ${city} レベル${info.maxLevel}`,
        body: `${city}に${info.badges.join('・')}が発表されています。自治体の発表を確認し、危険な場所から避難してください。`,
        region: city,
        severity: evacSeverity(info.maxLevel),
        metadata: {
          prefecture: prefectureNameByCode(prefCode),
          prefectureCode: prefCode,
          city,
          level: info.maxLevel,
          badges: info.badges,
          official: false,
          scopeKey: `pref:${prefCode}`,
        },
      });
    }
  }
  if (recognized === 0) {
    throw new SourceFormatError(
      'Yahoo!天気・災害の避難情報ページの形式を認識できませんでした',
    );
  }
  return {items, scopes, partialErrors};
}
