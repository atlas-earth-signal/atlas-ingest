import {
  capText,
  decodeHtmlEntities,
  latitudeOrNull,
  longitudeOrNull,
  normalizeDigits,
  numInRange,
  obj,
} from './shared.ts';

/**
 * 🌀 台風の諸元（呼名・号数・中心気圧・最大風速・最大瞬間風速・
 * 中心位置）。読めない項目は null のままにし、捏造しない。
 */
export interface TyphoonInfo {
  /**
   * 🌀 台風の呼名（かな表記優先、無ければ英字）。
   */
  typhoonName: string | null;
  /**
   * 🌀 台風の英字名（互換DTOの englishName 用）。無ければ null。
   */
  englishName: string | null;
  /**
   * 🌀 台風の号数（1〜99）。
   */
  typhoonNumber: number | null;
  /**
   * 🌀 中心気圧（hPa）。
   */
  centralPressureHpa: number | null;
  /**
   * 🌀 中心付近の最大風速（m/s）。
   */
  maxWindSpeedMs: number | null;
  /**
   * 🌀 最大瞬間風速（m/s）。
   */
  maxGustSpeedMs: number | null;
  latitude: number | null;
  longitude: number | null;
}

const EMPTY: TyphoonInfo = {
  typhoonName: null,
  englishName: null,
  typhoonNumber: null,
  centralPressureHpa: null,
  maxWindSpeedMs: null,
  maxGustSpeedMs: null,
  latitude: null,
  longitude: null,
};

/**
 * 🌀 台風諸元が1項目でも読めているか。
 */
export function hasTyphoonInfo(info: TyphoonInfo | null): info is TyphoonInfo {
  return (
    info !== null &&
    (info.typhoonName !== null ||
      info.englishName !== null ||
      info.typhoonNumber !== null ||
      info.centralPressureHpa !== null ||
      info.maxWindSpeedMs !== null ||
      info.maxGustSpeedMs !== null)
  );
}

/**
 * 🌀 台風諸元をmetadataへ入れる形（null項目は含めない）。
 */
export function typhoonMetadata(
  info: TyphoonInfo | null,
): Record<string, unknown> {
  if (!hasTyphoonInfo(info)) return {};
  return {
    // 🌀 typhoonName / typhoonNumber は表示用DTO用、name / number は
    // 互換DTOが読むキー。片方だけでは互換側で呼名・号数が落ちる。
    ...(info.typhoonName !== null
      ? {typhoonName: info.typhoonName, name: info.typhoonName}
      : {}),
    ...(info.englishName !== null ? {englishName: info.englishName} : {}),
    ...(info.typhoonNumber !== null
      ? {typhoonNumber: info.typhoonNumber, number: String(info.typhoonNumber)}
      : {}),
    ...(info.centralPressureHpa !== null
      ? {centralPressureHpa: info.centralPressureHpa}
      : {}),
    ...(info.maxWindSpeedMs !== null
      ? {maxWindSpeedMs: info.maxWindSpeedMs}
      : {}),
    ...(info.maxGustSpeedMs !== null
      ? {maxGustSpeedMs: info.maxGustSpeedMs}
      : {}),
  };
}

/**
 * 🌀 優先側を正として台風諸元を合成する（構造化要素 ＞ 平文抽出）。
 */
export function mergeTyphoonInfo(
  primary: TyphoonInfo | null,
  fallback: TyphoonInfo | null,
): TyphoonInfo | null {
  if (!primary) return fallback;
  if (!fallback) return primary;
  const merged: TyphoonInfo = {
    typhoonName: primary.typhoonName ?? fallback.typhoonName,
    englishName: primary.englishName ?? fallback.englishName,
    typhoonNumber: primary.typhoonNumber ?? fallback.typhoonNumber,
    centralPressureHpa:
      primary.centralPressureHpa ?? fallback.centralPressureHpa,
    maxWindSpeedMs: primary.maxWindSpeedMs ?? fallback.maxWindSpeedMs,
    maxGustSpeedMs: primary.maxGustSpeedMs ?? fallback.maxGustSpeedMs,
    latitude: primary.latitude ?? fallback.latitude,
    longitude: primary.longitude ?? fallback.longitude,
  };
  return merged.typhoonName !== null ||
    merged.typhoonNumber !== null ||
    merged.centralPressureHpa !== null ||
    merged.maxWindSpeedMs !== null ||
    merged.maxGustSpeedMs !== null ||
    merged.latitude !== null
    ? merged
    : null;
}

function pressureOrNull(v: number | null): number | null {
  // 🌀 解説資料の取りうる範囲は800〜1100hPa。
  return numInRange(v, 800, 1100);
}

function windOrNull(v: number | null): number | null {
  // 🌀 解説資料の最大風速・最大瞬間風速（m/s）は15〜155。
  // 熱帯低気圧段階の小さい値も落とさないよう下限は緩める。
  return v !== null && v > 0 ? numInRange(v, 0, 155) : null;
}

function numberOrNull(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const text = normalizeDigits(raw).trim();
  // 🌀 TyphoonNamePart/Numberは「0908」形式（年下2桁＋号数）。
  const m = text.match(/^(?:\d{2})?(\d{1,2})$/);
  if (!m) return null;
  return numInRange(Number(m[1]), 1, 99);
}

function nameOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = capText(raw.replace(/[　\s]+/g, ' ').trim(), 100);
  // 🌀 呼名はかな・英字のみ。説明文の混入を弾く。
  return /^[ァ-ヶー・A-Za-z][ァ-ヶー・A-Za-z -]*$/.test(text) ? text : null;
}

function tagText(block: string, tag: string): string | null {
  const m = block.match(
    new RegExp(
      `<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag}>`,
    ),
  );
  if (!m) return null;
  const text = decodeHtmlEntities(m[1]!.replace(/<[^>]+>/g, '')).trim();
  return text || null;
}

function attrValue(attrs: string, name: string): string | null {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1]!.replace(/[　\s]+/g, '') : null;
}

/**
 * 🌀 要素の属性 type/unit が一致する数値要素の値を読む。
 */
function typedNumber(
  block: string,
  tag: string,
  type: string,
  unit: string,
): number | null {
  for (const m of block.matchAll(
    new RegExp(
      `<(?:\\w+:)?${tag}\\b([^>]*)>([\\s\\S]*?)</(?:\\w+:)?${tag}>`,
      'g',
    ),
  )) {
    if (attrValue(m[1]!, 'type') !== type) continue;
    const unitAttr = attrValue(m[1]!, 'unit');
    if (unitAttr !== null && unitAttr !== unit) continue;
    const value = Number(normalizeDigits(m[2]!).trim());
    if (Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * 🌀 平文（全般台風情報VPTIの本文・見出し等）から台風諸元を
 * 厳格な定型句でのみ抽出する。地域別の風の予想
 * （「予想される最大風速（最大瞬間風速）九州南部 50メートル
 * （70メートル）」）を台風自体の諸元と誤認しないよう、
 * 最大風速は「中心付近の最大風速は」、最大瞬間風速はその直後の
 * 定型句に限定する。
 */
export function extractTyphoonFromText(
  text: string | null | undefined,
): TyphoonInfo | null {
  if (!text) return null;
  const normalized = normalizeDigits(text).replace(/[　\s]+/g, ' ');
  const number = numberOrNull(
    normalized.match(/台風第\s*(\d{1,2})\s*号/)?.[1] ?? null,
  );
  const pressure = pressureOrNull(
    normalized.match(/中心気圧は?\s*(\d{3,4})\s*(?:ヘクトパスカル|hPa)/)?.[1]
      ? Number(
          normalized.match(
            /中心気圧は?\s*(\d{3,4})\s*(?:ヘクトパスカル|hPa)/,
          )![1],
        )
      : null,
  );
  const windMatch = normalized.match(
    /中心付近の最大風速は?\s*(\d{1,3})\s*(?:メートル|m\/s)(?:\s*[、,]\s*最大瞬間風速は?\s*(\d{1,3})\s*(?:メートル|m\/s))?/,
  );
  const info: TyphoonInfo = {
    ...EMPTY,
    typhoonNumber: number,
    centralPressureHpa: pressure,
    maxWindSpeedMs: windOrNull(windMatch ? Number(windMatch[1]) : null),
    maxGustSpeedMs: windOrNull(windMatch?.[2] ? Number(windMatch[2]) : null),
  };
  return hasTyphoonInfo(info) ? info : null;
}

/**
 * 🌀 台風解析・予報情報（VPTW）の構造化要素から実況の台風諸元を
 * 読む。予報・推定の値（予報X時間後等）は実況と混同しないよう
 * 使わない。構造化要素が無い電文（全般台風情報VPTI等の平文）は
 * Text要素への厳格抽出へ落とす。
 */
export function parseTyphoonXml(xml: string): TyphoonInfo | null {
  const namePart = xml.match(
    /<(?:\w+:)?TyphoonNamePart(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?TyphoonNamePart>/,
  )?.[1];
  // 🌀 実況ブロック（DateTime type="実況" を含む MeteorologicalInfo）
  // だけを対象にする。推定・予報ブロックの気圧・風速は将来値である。
  let analysis: string | null = null;
  for (const m of xml.matchAll(
    /<(?:\w+:)?MeteorologicalInfo(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?MeteorologicalInfo>/g,
  )) {
    if (/<(?:\w+:)?DateTime\b[^>]*\btype="実況"/.test(m[1]!)) {
      analysis = m[1]!;
      break;
    }
  }
  const structured: TyphoonInfo = {
    typhoonName:
      nameOrNull(namePart ? tagText(namePart, 'NameKana') : null) ??
      nameOrNull(namePart ? tagText(namePart, 'Name') : null),
    englishName: nameOrNull(namePart ? tagText(namePart, 'Name') : null),
    typhoonNumber: numberOrNull(namePart ? tagText(namePart, 'Number') : null),
    centralPressureHpa: analysis
      ? pressureOrNull(typedNumber(analysis, 'Pressure', '中心気圧', 'hPa'))
      : null,
    maxWindSpeedMs: analysis
      ? windOrNull(typedNumber(analysis, 'WindSpeed', '最大風速', 'm/s'))
      : null,
    maxGustSpeedMs: analysis
      ? windOrNull(typedNumber(analysis, 'WindSpeed', '最大瞬間風速', 'm/s'))
      : null,
    latitude: null,
    longitude: null,
  };
  if (analysis) {
    // 🌀 中心位置（度）は10進数度表記。度分表記とは混同しない。
    for (const m of analysis.matchAll(
      /<(?:\w+:)?Coordinate\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?Coordinate>/g,
    )) {
      if (attrValue(m[1]!, 'type') !== '中心位置（度）') continue;
      const coord = m[2]!
        .trim()
        .match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)\/?$/);
      if (!coord) continue;
      structured.latitude = latitudeOrNull(Number(coord[1]));
      structured.longitude = longitudeOrNull(Number(coord[2]));
      if (structured.latitude === null || structured.longitude === null) {
        structured.latitude = null;
        structured.longitude = null;
      }
      break;
    }
  }
  if (hasTyphoonInfo(structured)) {
    // 🌀 号数だけ平文側にしか無い形にも備え、欠けた項目は補う。
    const texts = [
      ...xml.matchAll(
        /<(?:\w+:)?Text(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?Text>/g,
      ),
    ]
      .map(m => decodeHtmlEntities(m[1]!.replace(/<[^>]+>/g, '')))
      .join(' ');
    const title = tagText(xml, 'Title');
    return mergeTyphoonInfo(
      structured,
      extractTyphoonFromText(`${title ?? ''} ${texts}`),
    );
  }
  const texts = [
    ...xml.matchAll(/<(?:\w+:)?Text(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?Text>/g),
  ]
    .map(m => decodeHtmlEntities(m[1]!.replace(/<[^>]+>/g, '')))
    .join(' ');
  const title = tagText(xml, 'Title');
  return extractTyphoonFromText(`${title ?? ''} ${texts}`);
}

/**
 * 🌀 生ペイロードに埋め込まれた台風諸元を検証する（再処理経路）。
 */
export function validateTyphoonInfo(value: unknown): TyphoonInfo | null {
  const v = obj(value);
  const info: TyphoonInfo = {
    typhoonName:
      typeof v.typhoonName === 'string' ? nameOrNull(v.typhoonName) : null,
    englishName:
      typeof v.englishName === 'string' ? nameOrNull(v.englishName) : null,
    typhoonNumber: numInRange(
      typeof v.typhoonNumber === 'number' ? v.typhoonNumber : null,
      1,
      99,
    ),
    centralPressureHpa: pressureOrNull(
      typeof v.centralPressureHpa === 'number' ? v.centralPressureHpa : null,
    ),
    maxWindSpeedMs: windOrNull(
      typeof v.maxWindSpeedMs === 'number' ? v.maxWindSpeedMs : null,
    ),
    maxGustSpeedMs: windOrNull(
      typeof v.maxGustSpeedMs === 'number' ? v.maxGustSpeedMs : null,
    ),
    latitude: latitudeOrNull(
      typeof v.latitude === 'number' ? v.latitude : null,
    ),
    longitude: longitudeOrNull(
      typeof v.longitude === 'number' ? v.longitude : null,
    ),
  };
  if (info.latitude === null || info.longitude === null) {
    info.latitude = null;
    info.longitude = null;
  }
  return hasTyphoonInfo(info) ? info : null;
}
