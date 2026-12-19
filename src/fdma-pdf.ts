import {inflateSync} from 'node:zlib';
import {normalizeDigits, PREFECTURE_NAMES} from './shared.ts';

/**
 * ---------------------------------------------------------------
 * FDMA 報告 PDF の抽出。標準ライブラリのみで CID フォント PDF
 * （Type0/ToUnicode、FlateDecode、オブジェクトストリーム）から
 * 位置付きテキストランを取り出し、表自体の縦罫線から被害表を
 * 再構成する。2026-12-12 に実報告（台風報告第7報、三陸沖地震
 * 第14報）で検証済み。どちらも同じ14列の表（都道府県＋数値13件）
 * を使う。
 *
 * 安全規則。数値を出すのは表の形状が曖昧でなく、かつ全ての算術
 * 恒等式（列合計、負傷者小計、人的・住家合計）が成り立つ場合のみ。
 * 少しでも疑わしければ damage: null を返し、呼び出し側は見出し
 * のみのイベントにフォールバックする。誤った死傷者数は、ないより
 * 悪い。空セルは null（未報告）で、0とは区別する。
 * ---------------------------------------------------------------
 */

export interface PdfTextRun {
  x: number;
  y: number;
  fontSize: number;
  /**
   * ------------------
   * ポイント単位の実効文字間隔（Tc x フォントサイズ）。
   * ------------------
   */
  charSpacing: number;
  text: string;
}

/**
 * ------------------
 * 被害表1行（都道府県または合計）。未報告の数値は null で0と区別する。
 * ------------------
 */
export interface FdmaDamageRow {
  name: string;
  deaths: number | null;
  deathsRelated: number | null;
  missing: number | null;
  injuredSerious: number | null;
  injuredMinor: number | null;
  injuredTotal: number | null;
  humanTotal: number | null;
  housesDestroyed: number | null;
  housesHalfDestroyed: number | null;
  housesFloodAbove: number | null;
  housesFloodBelow: number | null;
  housesPartial: number | null;
  housesTotal: number | null;
}

/**
 * ------------------
 * PDF抽出結果。検証できない被害表は damage を null にする。
 * ------------------
 */
export interface FdmaReportExtraction {
  damage: {prefectures: FdmaDamageRow[]; total: FdmaDamageRow} | null;
  hq: string[];
}

/*
 * ------------------
 * PDF オブジェクト層
 * ------------------
 */

type PdfObjects = Map<number, string>;

function streamBytes(body: string): Uint8Array | null {
  const start = body.indexOf('stream');
  if (start < 0) return null;
  let dataStart = start + 'stream'.length;
  if (body[dataStart] === '\r') dataStart += 1;
  if (body[dataStart] === '\n') dataStart += 1;
  const end = body.lastIndexOf('endstream');
  if (end < dataStart) return null;
  let dataEnd = end;
  while (
    dataEnd > dataStart &&
    (body[dataEnd - 1] === '\n' || body[dataEnd - 1] === '\r')
  ) {
    dataEnd -= 1;
  }
  // ------------------
  // latin1 ビューはバイトを1対1に対応させるため、オフセットは有効なまま。
  // ------------------
  return Buffer.from(body.slice(dataStart, dataEnd), 'latin1');
}

function decodedStream(body: string): string | null {
  const bytes = streamBytes(body);
  if (!bytes) return null;
  try {
    const decoded = body.includes('/FlateDecode')
      ? inflateSync(bytes, {maxOutputLength: 32 * 1024 * 1024})
      : Buffer.from(bytes);
    return decoded.toString('latin1');
  } catch {
    return null;
  }
}

function parseObjects(data: Uint8Array): PdfObjects {
  const text = Buffer.from(data).toString('latin1');
  const objects: PdfObjects = new Map();
  for (const m of text.matchAll(/(\d+) 0 obj([\s\S]*?)endobj/g)) {
    if (objects.size >= 10_000) break;
    const num = Number(m[1]);
    if (Number.isInteger(num) && num > 0 && num <= 1_000_000) {
      objects.set(num, m[2]!);
    }
  }
  // ------------------
  // オブジェクトストリーム（圧縮されたオブジェクト辞書）を展開する。
  // ------------------
  for (const body of [...objects.values()]) {
    if (!body.includes('/ObjStm')) continue;
    const first = Number(body.match(/\/First (\d+)/)?.[1]);
    const decoded = decodedStream(body);
    if (!decoded || !Number.isFinite(first)) continue;
    if (first < 0 || first > decoded.length) continue;
    const header = decoded
      .slice(0, first)
      .trim()
      .split(/\s+/)
      .slice(0, 20_000)
      .map(Number);
    for (let i = 0; i + 1 < header.length; i += 2) {
      const num = header[i]!;
      const offset = header[i + 1]!;
      const end =
        i + 3 < header.length ? header[i + 3]! : decoded.length - first;
      if (
        !Number.isInteger(num) ||
        num <= 0 ||
        num > 1_000_000 ||
        !Number.isInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(end) ||
        end < offset ||
        first + end > decoded.length ||
        objects.size >= 10_000
      ) {
        continue;
      }
      if (!objects.has(num)) {
        objects.set(num, decoded.slice(first + offset, first + end));
      }
    }
  }
  return objects;
}

function parseToUnicode(cmapText: string): Map<number, string> {
  const cmap = new Map<number, string>();
  const decodeDst = (hex: string): string => {
    let out = '';
    for (let i = 0; i + 3 < hex.length; i += 4) {
      out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    }
    return out;
  };
  for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1]!.matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g,
    )) {
      if (cmap.size >= 70_000 || m[1]!.length > 8 || m[2]!.length > 64)
        continue;
      cmap.set(parseInt(m[1]!, 16), decodeDst(m[2]!));
    }
  }
  for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1]!.matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g,
    )) {
      const from = parseInt(m[1]!, 16);
      const to = parseInt(m[2]!, 16);
      const base = parseInt(m[3]!, 16);
      if (
        to < from ||
        to - from > 65536 ||
        base + (to - from) > 0xffff ||
        cmap.size >= 70_000
      )
        continue;
      for (let code = from; code <= to; code++) {
        cmap.set(code, String.fromCharCode(base + code - from));
      }
    }
    for (const m of block[1]!.matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]*)\]/g,
    )) {
      const from = parseInt(m[1]!, 16);
      const values = [...m[3]!.matchAll(/<([0-9a-fA-F]+)>/g)].slice(0, 10000);
      values.forEach((v, i) => {
        if (cmap.size < 70_000 && v[1]!.length <= 64) {
          cmap.set(from + i, decodeDst(v[1]!));
        }
      });
    }
  }
  return cmap;
}

function fontCmaps(objects: PdfObjects): Map<string, Map<number, string>> {
  const fonts = new Map<string, Map<number, string>>();
  for (const body of objects.values()) {
    if (!body.includes('/Font')) continue;
    for (const m of [...body.matchAll(/\/(F\w+|TT\d+)\s+(\d+) 0 R/g)].slice(
      0,
      100,
    )) {
      const fontObj = objects.get(Number(m[2]));
      if (!fontObj || fonts.has(m[1]!)) continue;
      const tu = fontObj.match(/\/ToUnicode (\d+) 0 R/);
      if (!tu) continue;
      const cmapText = decodedStream(objects.get(Number(tu[1])) ?? '');
      if (cmapText) fonts.set(m[1]!, parseToUnicode(cmapText));
    }
  }
  return fonts;
}

/*
 * ------------------
 * コンテンツストリームのラン
 * ------------------
 */

function charWidth(ch: string, fontSize: number): number {
  return (ch.codePointAt(0)! < 0x2e80 ? 0.5 : 1) * fontSize;
}

/**
 * ------------------
 * PDFから位置付きテキストランと縦罫線を取り出す。10MB超は拒否する。
 * ------------------
 */
export function extractPdfRuns(data: Uint8Array): {
  runs: PdfTextRun[];
  verticalLines: number[];
} {
  if (data.byteLength > 10 * 1024 * 1024) {
    return {runs: [], verticalLines: []};
  }
  const objects = parseObjects(data);
  const fonts = fontCmaps(objects);
  const runs: PdfTextRun[] = [];
  const verticalLines: number[] = [];
  const pages = [...objects.entries()]
    .filter(
      ([, body]) =>
        /\/Type\s*\/Page[^s]/.test(body) && body.includes('/Contents'),
    )
    .sort((a, b) => a[0] - b[0])
    .slice(0, 100);
  for (const [, page] of pages) {
    const contentsMatch = page.match(
      /\/Contents\s*\[([^\]]*)\]|\/Contents\s+(\d+) 0 R/,
    );
    if (!contentsMatch) continue;
    const contentNums = contentsMatch[1]
      ? [...contentsMatch[1].matchAll(/(\d+) 0 R/g)]
          .slice(0, 20)
          .map(m => Number(m[1]))
      : [Number(contentsMatch[2])];
    let font: string | null = null;
    let tfSize = 0;
    let tmScale = 1;
    let charSpacing = 0;
    const fontSize = (): number => tfSize * tmScale;
    let x = 0,
      y = 0,
      lineX = 0,
      lineY = 0;
    // ---------------------------------------------------------
    // 現在の変換行列（軸平行な部分集合）。複数列セクションは
    // cm のスケーリング／オフセットで配置される。
    // ---------------------------------------------------------
    let ctm = {a: 1, d: 1, e: 0, f: 0};
    const ctmStack: (typeof ctm)[] = [];
    const emit = (text: string): void => {
      const size = fontSize();
      if (
        !Number.isFinite(size) ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        text.length > 10000
      )
        return;
      if (text.trim() && runs.length < 100_000) {
        runs.push({
          x: ctm.a * x + ctm.e,
          y: ctm.d * y + ctm.f,
          fontSize: size * Math.abs(ctm.a),
          charSpacing: charSpacing * size * Math.abs(ctm.a),
          text,
        });
      }
      for (const ch of text) x += charWidth(ch, size) + charSpacing * size;
    };
    const decodeHex = (hex: string): string => {
      const cmap = font ? fonts.get(font) : undefined;
      if (!cmap) return '';
      let out = '';
      for (let i = 0; i + 3 < hex.length; i += 4) {
        out += cmap.get(parseInt(hex.slice(i, i + 4), 16)) ?? '';
      }
      return out;
    };
    for (const num of contentNums) {
      const content = decodedStream(objects.get(num) ?? '');
      if (!content) continue;
      const tokenPattern = new RegExp(
        [
          String.raw`\/(\w+) ([\d.]+) Tf`,
          String.raw`([-\d.]+) 0 0 ([-\d.]+) ([-\d.]+) ([-\d.]+) Tm`,
          String.raw`([-\d.]+) ([-\d.]+) T[dD]`,
          String.raw`([-\d.]+) Tc`,
          String.raw`<([0-9a-fA-F]+)>\s*Tj`,
          String.raw`\[((?:[^\[\]]|\([^)]*\))*)\]\s*TJ`,
          String.raw`\(((?:\\.|[^\\()])*)\)\s*Tj`,
          String.raw`([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) re`,
          String.raw`([-\d.]+) ([-\d.]+) m ([-\d.]+) ([-\d.]+) l`,
          String.raw`([-\d.]+) 0 0 ([-\d.]+) ([-\d.]+) ([-\d.]+) cm`,
          String.raw`\b(q|Q)\b`,
        ].join('|'),
        'g',
      );
      let tokenCount = 0;
      for (const m of content.matchAll(tokenPattern)) {
        if (++tokenCount > 200_000) break;
        if (m[1] !== undefined) {
          font = m[1];
          tfSize = Number(m[2]);
        } else if (m[3] !== undefined) {
          tmScale = Math.abs(Number(m[3])) || tmScale;
          x = lineX = Number(m[5]);
          y = lineY = Number(m[6]);
        } else if (m[7] !== undefined) {
          lineX += Number(m[7]) * (fontSize() || 1);
          lineY += Number(m[8]) * (fontSize() || 1);
          x = lineX;
          y = lineY;
        } else if (m[9] !== undefined) {
          charSpacing = Number(m[9]);
        } else if (m[10] !== undefined) {
          emit(decodeHex(m[10]));
        } else if (m[11] !== undefined) {
          for (const part of m[11].matchAll(
            /<([0-9a-fA-F]+)>|\(((?:\\.|[^\\()])*)\)|(-?[\d.]+)/g,
          )) {
            if (part[1] !== undefined) emit(decodeHex(part[1]));
            else if (part[2] !== undefined) emit(part[2]);
            else if (part[3] !== undefined) {
              x -= (Number(part[3]) / 1000) * fontSize();
            }
          }
        } else if (m[12] !== undefined) {
          emit(m[12].replace(/\\([()\\])/g, '$1'));
        } else if (m[13] !== undefined) {
          const [rx, , w, h] = [
            Number(m[13]),
            Number(m[14]),
            Number(m[15]),
            Number(m[16]),
          ];
          if (
            Number.isFinite(rx) &&
            Math.abs(w) < 2 &&
            Math.abs(h) > 20 &&
            verticalLines.length < 10_000
          ) {
            verticalLines.push(ctm.a * rx + ctm.e);
          }
        } else if (m[17] !== undefined) {
          const [x1, y1, x2, y2] = [
            Number(m[17]),
            Number(m[18]),
            Number(m[19]),
            Number(m[20]),
          ];
          if (
            Number.isFinite(x1) &&
            Math.abs(x1 - x2) < 0.5 &&
            Math.abs(y1 - y2) > 20 &&
            verticalLines.length < 10_000
          ) {
            verticalLines.push(ctm.a * x1 + ctm.e);
          }
        } else if (m[21] !== undefined) {
          const [a, d, e, f] = [
            Number(m[21]),
            Number(m[22]),
            Number(m[23]),
            Number(m[24]),
          ];
          ctm = {
            a: a * ctm.a,
            d: d * ctm.d,
            e: ctm.a * e + ctm.e,
            f: ctm.d * f + ctm.f,
          };
        } else if (m[25] !== undefined) {
          if (m[25] === 'q') {
            if (ctmStack.length < 100) ctmStack.push({...ctm});
          } else if (ctmStack.length > 0) ctm = ctmStack.pop()!;
        }
      }
    }
  }
  return {runs, verticalLines};
}

/*
 * ------------------
 * 被害表の再構成
 * ------------------
 */

const DAMAGE_COLUMNS = [
  'deaths',
  'deathsRelated',
  'missing',
  'injuredSerious',
  'injuredMinor',
  'injuredTotal',
  'humanTotal',
  'housesDestroyed',
  'housesHalfDestroyed',
  'housesFloodAbove',
  'housesFloodBelow',
  'housesPartial',
  'housesTotal',
] as const;

function emptyRow(name: string): FdmaDamageRow {
  return {
    name,
    deaths: null,
    deathsRelated: null,
    missing: null,
    injuredSerious: null,
    injuredMinor: null,
    injuredTotal: null,
    humanTotal: null,
    housesDestroyed: null,
    housesHalfDestroyed: null,
    housesFloodAbove: null,
    housesFloodBelow: null,
    housesPartial: null,
    housesTotal: null,
  };
}

/**
 * ------------------
 * 全項が存在する場合の a = b + c ...。欠けていれば自明に真。
 * ------------------
 */
function sumHolds(total: number | null, parts: (number | null)[]): boolean {
  if (total === null || parts.some(p => p === null)) return true;
  return total === parts.reduce((n: number, p) => n + (p ?? 0), 0);
}

function rowArithmeticHolds(row: FdmaDamageRow): boolean {
  if (
    row.deaths !== null &&
    row.deathsRelated !== null &&
    row.deathsRelated > row.deaths
  )
    return false;
  return (
    sumHolds(row.injuredTotal, [row.injuredSerious, row.injuredMinor]) &&
    // ------------------
    // deathsRelated は deaths の部分集合で、決して加算しない。
    // ------------------
    sumHolds(row.humanTotal, [row.deaths, row.missing, row.injuredTotal]) &&
    sumHolds(row.housesTotal, [
      row.housesDestroyed,
      row.housesHalfDestroyed,
      row.housesFloodAbove,
      row.housesFloodBelow,
      row.housesPartial,
    ])
  );
}

/**
 * ------------------
 * テキストランから被害表を再構成する。恒等式が崩れれば null。
 * ------------------
 */
export function damageFromRuns(
  runs: PdfTextRun[],
  verticalLines: number[],
): FdmaReportExtraction['damage'] {
  // ------------------
  // ヘッダの妥当性確認。表は自らを識別できなければならない。
  // ------------------
  const allText = runs.map(r => r.text).join('');
  if (
    !allText.includes('都道') ||
    !allText.includes('府県') ||
    !allText.includes('死者') ||
    !allText.includes('全壊')
  ) {
    return null;
  }
  // -----------------------------------------------------------
  // 表の縦罫線から列境界を得る。都道府県＋数値13列に対して
  // 罫線15本を1pt 以内でクラスタ化する。
  // -----------------------------------------------------------
  const boundaries: number[] = [];
  const finiteLines = verticalLines
    .filter(x => Number.isFinite(x))
    .slice(0, 10_000);
  for (const x of [...finiteLines].sort((a, b) => a - b)) {
    if (boundaries.length === 0 || x - boundaries[boundaries.length - 1]! > 1) {
      boundaries.push(x);
    }
  }
  // ----------------------------------------------------------
  // ページ上の他の表が余分な罫線を加え、一部は被害表の x 範囲内に
  // 入る。期待される間隔パターン（幅広の都道府県／死者列の後に
  // ほぼ均一な数値列11件）に合う境界15本を選び、余分なものは除く。
  // ----------------------------------------------------------
  let table: number[] | null = null;
  for (let i = 0; i < boundaries.length && !table; i++) {
    const candidate = [boundaries[i]!];
    let searchFrom = i + 1;
    for (let col = 0; col < DAMAGE_COLUMNS.length + 1; col++) {
      const expected = col < 2 ? 44 : 34;
      const prev = candidate[candidate.length - 1]!;
      // ------------------
      // ソート済み境界を前進走査し、期待間隔に最も近いものを選ぶ。
      // ------------------
      let next: number | undefined;
      let nextIndex = -1;
      for (let j = searchFrom; j < boundaries.length; j++) {
        const x = boundaries[j]!;
        if (x <= prev + 20) continue;
        if (x - prev - expected > 8) break;
        if (
          next === undefined ||
          Math.abs(x - prev - expected) < Math.abs(next - prev - expected)
        ) {
          next = x;
          nextIndex = j;
        }
      }
      if (next === undefined || Math.abs(next - prev - expected) > 8) break;
      candidate.push(next);
      searchFrom = nextIndex + 1;
    }
    if (candidate.length === DAMAGE_COLUMNS.length + 2) table = candidate;
  }
  if (!table) return null;
  boundaries.length = 0;
  boundaries.push(...table);
  // --------------------------------------------------------------
  // 都道府県名は広い文字間隔で分割されて届く（鹿児 + 島県、
  // 合　 + 計）。ベースラインを共有する第1列のランを結合する。
  // --------------------------------------------------------------
  const firstColumn = runs
    .filter(
      r =>
        r.x >= boundaries[0]! - 2 &&
        r.x < boundaries[1]! &&
        r.fontSize >= 7 &&
        r.fontSize <= 10,
    )
    .slice(0, 5000)
    .sort((a, b) => a.y - b.y);
  const rowAnchors: {name: string; y: number}[] = [];
  // ------------------
  // y でグループ化してから行ラベルを探す（全ラン走査の二乗回避）。
  // ------------------
  for (let start = 0; start < firstColumn.length;) {
    let end = start + 1;
    while (
      end < firstColumn.length &&
      Math.abs(firstColumn[end]!.y - firstColumn[start]!.y) <= 3
    ) {
      end++;
    }
    const line = firstColumn.slice(start, end).sort((a, b) => a.x - b.x);
    const y = firstColumn[start]!.y;
    for (let i = 0; i < line.length; i++) {
      let name = '';
      for (let j = i; j < line.length; j++) {
        name += line[j]!.text.replace(/[\s　]/g, '');
        if (name.length > 10) break;
        if (PREFECTURE_NAMES.includes(name) || name === '合計') {
          rowAnchors.push({name, y});
        }
      }
    }
    start = end;
  }
  // ------------------
  // 同じ都道府県・合計が複数行ある表は曖昧として拒否する。
  // ------------------
  const anchorNames = rowAnchors.map(a => a.name);
  if (new Set(anchorNames).size !== anchorNames.length) return null;
  // ------------------
  // 表の上から下の順。
  // ------------------
  rowAnchors.sort((a, b) => b.y - a.y);
  const totalAnchor = rowAnchors.find(r => r.name === '合計');
  const prefAnchors = rowAnchors.filter(r => r.name !== '合計');
  if (!totalAnchor || prefAnchors.length === 0) return null;

  // ------------------
  // 数字ランを y 順に索引化し、行ごとに範囲だけ走査する。
  // ------------------
  const numericRuns = runs
    .filter(r => /^\d+$/.test(normalizeDigits(r.text).replace(/,/g, '').trim()))
    .sort((a, b) => a.y - b.y);
  const runsNearY = (y: number): PdfTextRun[] => {
    let lo = 0;
    let hi = numericRuns.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (numericRuns[mid]!.y < y - 3) lo = mid + 1;
      else hi = mid;
    }
    const out: PdfTextRun[] = [];
    for (
      let i = lo;
      i < numericRuns.length && numericRuns[i]!.y <= y + 3;
      i++
    ) {
      out.push(numericRuns[i]!);
    }
    return out;
  };

  const buildRow = (anchor: {
    name: string;
    y: number;
  }): FdmaDamageRow | null => {
    const row = emptyRow(anchor.name);
    // ---------------------------------------------------------
    // セルの数字は複数のランとして届くことがある（"60" + "3"、
    // "1" + "2"）。列ごとに集めて x 順に結合する。以下の算術恒等式が、
    // 元々1つの数でなかったものを結合しないためのガードである。
    // ---------------------------------------------------------
    const cells = new Map<number, {x: number; text: string}[]>();
    for (const run of runsNearY(anchor.y)) {
      const text = normalizeDigits(run.text).replace(/,/g, '').trim();
      // ------------------------------------------------------
      // 1つの TJ ランが Tc で間隔を空けた複数セルを持つことがある
      // （数字の送り幅＝半角 em＋間隔、1列分離れている）。それらを
      // 実際の位置にある数字ごとのトークンへ展開する。
      // ------------------------------------------------------
      const tokens =
        text.length > 1 && run.charSpacing > run.fontSize * 1.5
          ? [...text].map((digit, i) => ({
              text: digit,
              x: run.x + i * (run.fontSize / 2 + run.charSpacing),
            }))
          : [{text, x: run.x}];
      for (const token of tokens) {
        const centre = token.x + (token.text.length * run.fontSize) / 4;
        const column = boundaries.findIndex(
          (left, i) =>
            i >= 1 &&
            centre >= left &&
            centre < (boundaries[i + 1] ?? Infinity),
        );
        if (column < 1) continue;
        cells.set(column, [...(cells.get(column) ?? []), token]);
      }
    }
    for (const [column, tokens] of cells) {
      const key = DAMAGE_COLUMNS[column - 1]!;
      const digits = tokens
        .sort((a, b) => a.x - b.x)
        .map(tok => tok.text)
        .join('');
      // ------------------
      // 桁数・上限を超える数値は精度を信頼せず表全体を拒否する。
      // ------------------
      if (digits.length > 9) return null;
      const value = Number(digits);
      if (!Number.isSafeInteger(value) || value > 100_000_000) return null;
      row[key] = value;
    }
    return row;
  };

  const prefectures: FdmaDamageRow[] = [];
  for (const anchor of prefAnchors) {
    const row = buildRow(anchor);
    if (!row || !rowArithmeticHolds(row)) return null;
    prefectures.push(row);
  }
  const total = buildRow(totalAnchor);
  if (!total || !rowArithmeticHolds(total)) return null;
  // ---------------------------------------------------------
  // 全列の合計は都道府県行の和と等しくなければならない
  // （空の都道府県セルを未報告と数えるのは、合計も空の場合か、
  // 報告済みの和が既に一致している場合のみ）。
  // ---------------------------------------------------------
  for (const key of DAMAGE_COLUMNS) {
    const reported = prefectures
      .map(r => r[key])
      .filter((v): v is number => v !== null);
    const sum = reported.reduce((n, v) => n + v, 0);
    if (total[key] === null) {
      if (reported.length > 0) return null;
    } else if (sum !== total[key]) {
      return null;
    }
  }
  return {prefectures, total};
}

/**
 * ------------------
 * 消防庁報告PDFから被害表と対策本部状況を抽出する。
 * ------------------
 */
export function extractFdmaReport(data: Uint8Array): FdmaReportExtraction {
  const {runs, verticalLines} = extractPdfRuns(data);
  // ---------------------------------------------------------------
  // hq（災害対策本部設置状況）はテキストランが列をまたいで
  // 交錯する複数列レイアウトで、安全な再構成はできなかったため、
  // 文字化けさせるより空のままにする。
  // ---------------------------------------------------------------
  return {damage: damageFromRuns(runs, verticalLines), hq: []};
}
