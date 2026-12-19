import {inflateSync} from 'node:zlib';
import {prefectureAt} from '@atlas-earth-signal/earth-signal-core';
import {parseJson, SourceFormatError, str} from './adapter.ts';
import {obj} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * JMA タイル（zoom-8 PNG）の幾何、フレーム選択、PNG デコード。
 * 不明な不透明色・部分アルファ・想定外形状は形式エラーとし、
 * 黙って除外しない。展開後サイズにも上限を設ける。
 * ------------------------------------------------------------------
 */

const JMATILE_BASE = 'https://www.jma.go.jp/bosai/jmatile/data';
/**
 * ------------------
 * 気象庁タイル配信の基底URL。取得URL組み立てで共有する。
 * ------------------
 */
export {JMATILE_BASE};

/**
 * ------------------
 * タイル1辺のピクセル数。気象庁タイルの仕様値である。
 * ------------------
 */
export const TILE_SIZE = 256;
/**
 * ------------------
 * 使うタイルのズームレベル。座標変換と取得URLで共有する。
 * ------------------
 */
export const TILE_ZOOM = 8;

/**
 * ------------------
 * 雷活動（thns）凡例色（0xRRGGBB）-> レベル1..4。
 * ------------------
 */
export const LIGHTNING_COLOR_LEVELS: Readonly<Record<number, number>> =
  Object.freeze({
    0xfaf500: 1,
    0xffaa00: 2,
    0xff2800: 3,
    0xc800ff: 4,
  });
/**
 * ------------------
 * 雷活動度レベル（0〜4）の日本語表示。
 * ------------------
 */
export const LIGHTNING_LEVEL_NAMES: Readonly<Record<number, string>> =
  Object.freeze({
    0: '活動なし',
    1: '雷可能性あり',
    2: '雷あり',
    3: 'やや激しい雷',
    4: '激しい雷',
  });

/**
 * ------------------
 * キキクル危険度凡例色（0xRRGGBB）-> レベル2..5（警戒レベル尺度）。
 * ------------------
 */
export const RISK_COLOR_LEVELS: Readonly<Record<number, number>> =
  Object.freeze({
    0xf2e700: 2,
    0xff2800: 3,
    0xaa00aa: 4,
    0x0c000c: 5,
  });
/**
 * ------------------
 * キキクル危険度レベル（2〜5）の日本語表示。警戒レベル尺度に合わせる。
 * ------------------
 */
export const RISK_LEVEL_NAMES: Readonly<Record<number, string>> = Object.freeze(
  {
    2: '注意',
    3: '警戒',
    4: '危険',
    5: '災害切迫',
  },
);

/**
 * ------------------
 * 主要島と南西諸島をカバーする zoom-8 タイル（245枚）。
 * ------------------
 */
export function tileCoords(): {x: number; y: number}[] {
  const coords: {x: number; y: number}[] = [];
  for (let x = 219; x < 233; x++)
    for (let y = 99; y < 115; y++) coords.push({x, y});
  for (let x = 215; x < 222; x++)
    for (let y = 115; y < 118; y++) coords.push({x, y});
  return coords;
}

/**
 * ------------------
 * タイル中心の緯度・経度を返す。都道府県集約の判定点に使う。
 * ------------------
 */
export function tileCenterLatLon(
  x: number,
  y: number,
): {latitude: number; longitude: number} {
  const n = 2 ** TILE_ZOOM;
  const longitude = ((x + 0.5) / n) * 360 - 180;
  const latitude =
    (Math.atan(Math.sinh(Math.PI - (2 * Math.PI * (y + 0.5)) / n)) * 180) /
    Math.PI;
  return {latitude, longitude};
}

/**
 * ------------------
 * UTC 14桁タイムスタンプ（YYYYMMDDHHMMSS）-> ISO 8601、または null。
 * ------------------
 */
export function time14ToIso(t: unknown): string | null {
  if (typeof t !== 'string' || !/^\d{14}$/.test(t)) return null;
  const [y, mo, d, h, mi, s] = [
    +t.slice(0, 4),
    +t.slice(4, 6),
    +t.slice(6, 8),
    +t.slice(8, 10),
    +t.slice(10, 12),
    +t.slice(12, 14),
  ];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  // ------------------
  // Date.UTC が正規化してしまう13月などの繰り上がりを拒否する。
  // ------------------
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d ||
    date.getUTCHours() !== h ||
    date.getUTCMinutes() !== mi ||
    date.getUTCSeconds() !== s
  )
    return null;
  return date.toISOString();
}

/**
 * ------------------
 * タイルフレームの基準時刻・有効時刻・要素一覧。
 * ------------------
 */
export interface TileFrame {
  basetime: string;
  validtime: string;
  member: string;
  validtimeIso: string;
}

/**
 * ------------------------------------------------------------------
 * 全必須要素を持つ最新の実況フレーム（basetime == validtime）を選ぶ。
 * 予報フレームは無視する。構造上の想定外は全て SourceFormatError。
 * ------------------------------------------------------------------
 */
export function parseTargetTimes(
  text: string,
  requiredElements: readonly string[],
): TileFrame {
  const root = parseJson(text);
  if (!Array.isArray(root) || root.length === 0 || root.length > 1000) {
    throw new SourceFormatError(
      'タイル時刻一覧の応答形式を認識できませんでした（空でない配列ではありません）',
    );
  }
  let best: TileFrame | null = null;
  for (const rawEntry of root) {
    if (!rawEntry || typeof rawEntry !== 'object') {
      throw new SourceFormatError(
        'タイル時刻一覧の項目形式を認識できませんでした（オブジェクトではありません）',
      );
    }
    const entry = obj(rawEntry);
    const basetime = entry.basetime;
    const validtime = entry.validtime;
    const elements = entry.elements;
    if (
      typeof basetime !== 'string' ||
      typeof validtime !== 'string' ||
      !Array.isArray(elements) ||
      elements.length > 100 ||
      !elements.every(el => typeof el === 'string')
    ) {
      throw new SourceFormatError(
        'タイル時刻一覧の項目に basetime/validtime/elements がありません',
      );
    }
    // ------------------
    // 予報フレーム
    // ------------------
    if (basetime !== validtime) continue;
    if (!requiredElements.every(el => elements.includes(el))) continue;
    const validtimeIso = time14ToIso(validtime);
    if (validtimeIso === null || time14ToIso(basetime) === null) {
      throw new SourceFormatError(
        `タイルフレーム時刻を解釈できませんでした: ${basetime}`,
      );
    }
    const member = str(entry.member) ?? 'none';
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(member)) {
      throw new SourceFormatError(
        'タイル時刻一覧の member を解釈できませんでした',
      );
    }
    if (!best || validtime > best.validtime) {
      best = {basetime, validtime, member, validtimeIso};
    }
  }
  if (!best)
    throw new SourceFormatError(
      '必要な要素を持つ実況タイルフレームがありませんでした',
    );
  return best;
}

/*
 * ------------------
 * PNG タイルのデコード
 * ------------------
 */

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilter(
  raw: Uint8Array,
  height: number,
  rowBytes: number,
  bpp: number,
): Uint8Array[] {
  if (raw.length < height * (rowBytes + 1)) {
    throw new SourceFormatError('タイルPNGの画素データが途中で切れています');
  }
  const rows: Uint8Array[] = [];
  let prev = new Uint8Array(rowBytes);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++]!;
    const line = Uint8Array.from(raw.subarray(p, p + rowBytes));
    p += rowBytes;
    if (filter === 1) {
      for (let i = bpp; i < rowBytes; i++)
        line[i] = (line[i]! + line[i - bpp]!) & 0xff;
    } else if (filter === 2) {
      for (let i = 0; i < rowBytes; i++) line[i] = (line[i]! + prev[i]!) & 0xff;
    } else if (filter === 3) {
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? line[i - bpp]! : 0;
        line[i] = (line[i]! + ((a + prev[i]!) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? line[i - bpp]! : 0;
        const b = prev[i]!;
        const c = i >= bpp ? prev[i - bpp]! : 0;
        line[i] = (line[i]! + paeth(a, b, c)) & 0xff;
      }
    } else if (filter !== 0) {
      throw new SourceFormatError(
        `タイルPNGのフィルタ ${filter} には対応していません`,
      );
    }
    rows.push(line);
    prev = line;
  }
  return rows;
}

interface PngImage {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  palette: [number, number, number][];
  trns: Uint8Array | null;
  raw: Uint8Array;
}

const MAX_TILE_PNG_BYTES = 2 * 1024 * 1024;

function parsePng(data: Uint8Array): PngImage {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (
    data.length < 8 ||
    data.length > MAX_TILE_PNG_BYTES ||
    signature.some((b, i) => data[i] !== b)
  ) {
    throw new SourceFormatError(
      'タイルPNGにPNGシグネチャがありません（PNGではない応答です）',
    );
  }
  let ihdr: number[] | null = null;
  const palette: [number, number, number][] = [];
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let p = 8;
  let chunkCount = 0;
  let idatBytes = 0;
  while (p + 8 <= data.length) {
    if (++chunkCount > 100) {
      throw new SourceFormatError(
        'タイルPNGのチャンクが多すぎます（上限を超えたため解析しませんでした）',
      );
    }
    const length =
      ((data[p]! << 24) |
        (data[p + 1]! << 16) |
        (data[p + 2]! << 8) |
        data[p + 3]!) >>>
      0;
    const type = String.fromCharCode(
      data[p + 4]!,
      data[p + 5]!,
      data[p + 6]!,
      data[p + 7]!,
    );
    const chunk = data.subarray(p + 8, p + 8 + length);
    if (chunk.length < length)
      throw new SourceFormatError('タイルPNGのチャンクが途中で切れています');
    if (type === 'IHDR') {
      if (chunk.length < 13) {
        throw new SourceFormatError('タイルPNGのIHDRが途中で切れています');
      }
      const view = new DataView(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength,
      );
      ihdr = [
        view.getUint32(0),
        view.getUint32(4),
        chunk[8]!,
        chunk[9]!,
        chunk[12]!,
      ];
    } else if (type === 'PLTE') {
      if (chunk.length % 3 !== 0 || chunk.length > 256 * 3) {
        throw new SourceFormatError('タイルPNGのパレットが不正です');
      }
      for (let i = 0; i + 2 < chunk.length; i += 3)
        palette.push([chunk[i]!, chunk[i + 1]!, chunk[i + 2]!]);
    } else if (type === 'tRNS') {
      if (chunk.length > 256) {
        throw new SourceFormatError('タイルPNGの透過チャンクが不正です');
      }
      trns = Uint8Array.from(chunk);
    } else if (type === 'IDAT') {
      idatBytes += chunk.length;
      if (idatBytes > MAX_TILE_PNG_BYTES) {
        throw new SourceFormatError(
          'タイルPNGの画素データが大きすぎます（展開上限を超えました）',
        );
      }
      idat.push(Uint8Array.from(chunk));
    } else if (type === 'IEND') {
      break;
    }
    p += 12 + length;
  }
  if (!ihdr) throw new SourceFormatError('タイルPNGにIHDRがありません');
  const [width, height, bitDepth, colorType, interlace] = ihdr as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (interlace !== 0)
    throw new SourceFormatError(
      'インターレース形式のタイルPNGには対応していません',
    );
  if (width !== TILE_SIZE || height !== TILE_SIZE) {
    throw new SourceFormatError(
      `タイルPNGの寸法が想定と違います（${width}x${height}）`,
    );
  }
  let raw: Uint8Array;
  try {
    // ------------------
    // 256x256 RGBA の最大展開量で打ち切る（展開爆弾対策）。
    // ------------------
    raw = inflateSync(Buffer.concat(idat.map(c => Buffer.from(c))), {
      maxOutputLength: height * (1 + width * 4),
    });
  } catch {
    throw new SourceFormatError('タイルPNGの画素データを展開できませんでした');
  }
  return {width, height, bitDepth, colorType, palette, trns, raw};
}

/**
 * ------------------------------------------------------------------
 * タイル PNG 1枚をデコードし、存在する最大凡例レベルを返す
 * （完全透明なら0）。不明な不透明色と部分アルファは形式エラーとする。
 * ------------------------------------------------------------------
 */
export function pngMaxLevel(
  data: Uint8Array,
  colorLevels: Record<number, number>,
): number {
  // ------------------
  // ピクセル単位デコードと検証を共有し、二重実装の差異をなくす。
  // ------------------
  let maxLevel = 0;
  for (const level of pngPixelLevels(data, colorLevels)) {
    if (level > maxLevel) maxLevel = level;
  }
  return maxLevel;
}

/*
 * ------------------
 * ピクセル単位の危険度（都道府県集約用）
 * ------------------
 */

/**
 * -----------------------------------------------------------------
 * ピクセルごとの凡例レベル（0＝透明）、行優先。pngMaxLevel と
 * 同じ形式検証。不明な不透明色と部分アルファは形式エラーで、
 * 黙って除外することは決してない。
 * -----------------------------------------------------------------
 */
export function pngPixelLevels(
  data: Uint8Array,
  colorLevels: Record<number, number>,
): Uint8Array {
  const {width, height, bitDepth, colorType, palette, trns, raw} =
    parsePng(data);
  const levels = new Uint8Array(width * height);
  if (colorType === 3) {
    if (![1, 2, 4, 8].includes(bitDepth)) {
      throw new SourceFormatError(
        `タイルPNGのパレットビット深度が想定と違います（${bitDepth}）`,
      );
    }
    // ---------------------------------------------------------------
    // 実際に使われたパレット色だけを検証する。未使用色の異常で
    // タイル全体を落とさない（pngMaxLevel の従来挙動に合わせる）。
    // ---------------------------------------------------------------
    const indexLevelCache = new Map<number, number>();
    const indexLevel = (idx: number): number => {
      const cached = indexLevelCache.get(idx);
      if (cached !== undefined) return cached;
      const rgb = palette[idx];
      if (!rgb) {
        throw new SourceFormatError(
          `タイルPNGのパレット番号が範囲外です（${idx}）`,
        );
      }
      const alpha = trns && idx < trns.length ? trns[idx]! : 255;
      let level = 0;
      if (alpha !== 0) {
        if (alpha !== 255) {
          throw new SourceFormatError(
            'タイルPNGに半透明の画素があります（凡例色として判定できません）',
          );
        }
        const found = colorLevels[(rgb[0] << 16) | (rgb[1] << 8) | rgb[2]];
        if (found === undefined) {
          throw new SourceFormatError(
            `タイルPNGに凡例にない色の画素があります（RGB ${rgb[0]},${rgb[1]},${rgb[2]}。凡例変更の疑いがあります）`,
          );
        }
        level = found;
      }
      indexLevelCache.set(idx, level);
      return level;
    };
    const rowBytes = Math.ceil((width * bitDepth) / 8);
    const rows = unfilter(raw, height, rowBytes, 1);
    for (let y = 0; y < height; y++) {
      const line = rows[y]!;
      for (let x = 0; x < width; x++) {
        let idx: number;
        if (bitDepth === 8) idx = line[x]!;
        else if (bitDepth === 4)
          idx = x % 2 === 0 ? line[x >> 1]! >> 4 : line[x >> 1]! & 0x0f;
        else if (bitDepth === 2)
          idx = (line[x >> 2]! >> (6 - 2 * (x % 4))) & 0x03;
        else idx = (line[x >> 3]! >> (7 - (x % 8))) & 0x01;
        levels[y * width + x] = indexLevel(idx);
      }
    }
    return levels;
  }
  if (colorType === 2 || colorType === 6) {
    if (bitDepth !== 8)
      throw new SourceFormatError(
        `タイルPNGのRGBビット深度が想定と違います（${bitDepth}）`,
      );
    const bpp = colorType === 6 ? 4 : 3;
    const rows = unfilter(raw, height, width * bpp, bpp);
    for (let y = 0; y < height; y++) {
      const line = rows[y]!;
      for (let x = 0; x < width; x++) {
        if (colorType === 6) {
          const alpha = line[x * 4 + 3]!;
          if (alpha === 0) continue;
          if (alpha !== 255)
            throw new SourceFormatError(
              'タイルPNGに半透明の画素があります（凡例色として判定できません）',
            );
        }
        const key =
          (line[x * bpp]! << 16) |
          (line[x * bpp + 1]! << 8) |
          line[x * bpp + 2]!;
        const level = colorLevels[key];
        if (level === undefined)
          throw new SourceFormatError(
            'タイルPNGに凡例にない色の画素があります（凡例変更の疑いがあります）',
          );
        levels[y * width + x] = level;
      }
    }
    return levels;
  }
  throw new SourceFormatError(
    `タイルPNGのカラータイプ ${colorType} には対応していません`,
  );
}

/**
 * -----------------------------------------------------------------
 * 1タイル内の都道府県別最大レベル。色付きピクセル位置から得る
 * （2 px ごとにサンプリング、zoom 8 で約1 km、キキクルメッシュに
 * 合わせる）。タイル中心への帰属では zoom 8 で小さい都道府県を
 * 完全に取りこぼすが、ピクセル位置では取りこぼさない。
 * -----------------------------------------------------------------
 */
export function tilePrefectureLevels(
  data: Uint8Array,
  colorLevels: Record<number, number>,
  tileX: number,
  tileY: number,
  minLevel = 2,
): Record<string, number> {
  const levels = pngPixelLevels(data, colorLevels);
  const out: Record<string, number> = {};
  const n = 2 ** TILE_ZOOM;
  for (let py = 0; py < TILE_SIZE; py += 2) {
    for (let px = 0; px < TILE_SIZE; px += 2) {
      const level = levels[py * TILE_SIZE + px]!;
      if (level < minLevel) continue;
      const longitude = ((tileX + (px + 0.5) / TILE_SIZE) / n) * 360 - 180;
      const latitude =
        (Math.atan(
          Math.sinh(
            Math.PI - (2 * Math.PI * (tileY + (py + 0.5) / TILE_SIZE)) / n,
          ),
        ) *
          180) /
        Math.PI;
      const pref = prefectureAt(latitude, longitude, 0.05);
      if (pref && (out[pref] ?? 0) < level) out[pref] = level;
    }
  }
  return out;
}
