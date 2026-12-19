/**
 * ------------------------------------------------------------------
 * ingest 内部の共通処理。外部データは信頼しない前提で、型の絞り込み、
 * 文字列・数値の上限、HTML/XML エンティティの安全な復号、日付の
 * 実在確認、同時実行制限、容量上限付きキャッシュをここへ集約する。
 * 公開 API ではない（index.ts からは export しない）。
 * ------------------------------------------------------------------
 */

export type Obj = Record<string, unknown>;

/**
 * ------------------
 * オブジェクトでなければ空オブジェクトとして扱う。
 * ------------------
 */
export const obj = (v: unknown): Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};

/**
 * ------------------
 * 配列でなければ空配列として扱う。
 * ------------------
 */
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * ------------------
 * 文字列でなければ代替値を返す。
 * ------------------
 */
export const strOr = (v: unknown, fallback = ''): string =>
  typeof v === 'string' ? v : fallback;

/**
 * ------------------
 * 上限を超えた文字列を切り詰める（末尾の空白は落とす）。
 * ------------------
 */
export function capText(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).trimEnd();
}

/**
 * ------------------
 * 有限数で、かつ範囲内ならその値、そうでなければ null。
 * ------------------
 */
export function numInRange(
  v: number | null | undefined,
  min: number,
  max: number,
): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
    ? v
    : null;
}

/**
 * ------------------
 * 緯度として妥当な値だけを通す。
 * ------------------
 */
export const latitudeOrNull = (v: number | null | undefined): number | null =>
  numInRange(v, -90, 90);

/**
 * ------------------
 * 経度として妥当な値だけを通す。
 * ------------------
 */
export const longitudeOrNull = (v: number | null | undefined): number | null =>
  numInRange(v, -180, 180);

/**
 * ------------------
 * マグニチュードとして妥当な値だけを通す。
 * ------------------
 */
export const magnitudeOrNull = (v: number | null | undefined): number | null =>
  numInRange(v, -2, 10.5);

/**
 * ------------------
 * 深さ（km）として妥当な値だけを通す。
 * ------------------
 */
export const depthOrNull = (v: number | null | undefined): number | null =>
  numInRange(v, -5, 800);

/*
 * ------------------
 * 都道府県名（JIS コード順）
 * ------------------
 */
export const PREFECTURE_NAMES: readonly string[] = Object.freeze([
  '北海道',
  '青森県',
  '岩手県',
  '宮城県',
  '秋田県',
  '山形県',
  '福島県',
  '茨城県',
  '栃木県',
  '群馬県',
  '埼玉県',
  '千葉県',
  '東京都',
  '神奈川県',
  '新潟県',
  '富山県',
  '石川県',
  '福井県',
  '山梨県',
  '長野県',
  '岐阜県',
  '静岡県',
  '愛知県',
  '三重県',
  '滋賀県',
  '京都府',
  '大阪府',
  '兵庫県',
  '奈良県',
  '和歌山県',
  '鳥取県',
  '島根県',
  '岡山県',
  '広島県',
  '山口県',
  '徳島県',
  '香川県',
  '愛媛県',
  '高知県',
  '福岡県',
  '佐賀県',
  '長崎県',
  '熊本県',
  '大分県',
  '宮崎県',
  '鹿児島県',
  '沖縄県',
]);

/**
 * ------------------
 * 都道府県コード（"01".."47"）から名前を引く。
 * ------------------
 */
export function prefectureNameByCode(code: string): string | null {
  if (!/^\d{2}$/.test(code)) return null;
  return PREFECTURE_NAMES[Number(code) - 1] ?? null;
}

/*
 * ------------------
 * HTML / XML テキスト処理
 * ------------------
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/**
 * ------------------------------------------------------------------
 * HTML エンティティを復号する。範囲外・サロゲートの数値参照は
 * 例外にせず原文のまま残す（外部 HTML の `&#99999999;` で
 * String.fromCodePoint が RangeError を投げ、ポーリング全体が
 * 内部エラーになる事故を防ぐ）。
 * ------------------------------------------------------------------
 */
export function decodeHtmlEntities(html: string): string {
  return html.replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g,
    (whole, body: string) => {
      if (
        body.startsWith('#x') ||
        body.startsWith('#X') ||
        body.startsWith('#')
      ) {
        const hex = body[1] === 'x' || body[1] === 'X';
        const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (
          !Number.isFinite(code) ||
          code < 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        )
          return whole;
        return String.fromCodePoint(code);
      }
      return NAMED_ENTITIES[body] ?? whole;
    },
  );
}

/**
 * ------------------
 * 全角数字と全角コロンを半角へ寄せる。
 * ------------------
 */
export function normalizeDigits(text: string): string {
  return text
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/：/g, ':');
}

/**
 * ------------------
 * HTML 断片をテキスト化する（br は改行、タグは除去）。
 * ------------------
 */
export function htmlToText(fragment: string): string {
  const s = fragment.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
  return s.replace(/[ \t]+/g, ' ');
}

/**
 * ------------------------------------------------------------------
 * XML/HTML の単純なタグ本文を取り出す。CDATA の中身はそのまま、
 * それ以外はエンティティを復号し、入れ子タグはテキスト化する。
 * 名前空間接頭辞（geo:lat 等）はタグ名の一部としてそのまま扱う。
 * ------------------------------------------------------------------
 */
export function xmlTagText(block: string, tag: string): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = block.match(
    new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`),
  );
  if (!m) return null;
  const inner = m[1]!;
  const cdata = inner.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  const text = cdata
    ? cdata[1]!.trim()
    : decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
  return text || null;
}

/*
 * ------------------
 * 日付処理
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * 実在する暦日・時刻だけを JST オフセット付き ISO 8601 にする。
 * 2月31日や25時のような値は Date の繰り上がりに任せず null を返す。
 * ------------------------------------------------------------------
 */
export function jstIsoOrNull(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): string | null {
  if (![year, month, day, hour, minute, second].every(Number.isInteger))
    return null;
  if (
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  )
    return null;
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second
  )
    return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${year}-${p(month)}-${p(day)}T${p(hour)}:${p(minute)}:${p(second)}+09:00`;
}

/**
 * ------------------
 * 日本語日時（YYYY年M月D日 H時M分）から JST ISO を作る。
 * ------------------
 */
export function parseJapaneseDatetime(text: string): string | null {
  const m = normalizeDigits(text).match(
    /(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2})[時:](\d{1,2})分?/,
  );
  return m ? jstIsoOrNull(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!) : null;
}

/**
 * ------------------------------------------------------------------
 * 解釈可能な日時文字列だけを通す（表記は元のまま保持する）。
 * externalId に時刻文字列を埋める経路があるため、ここで表記を
 * 変えると既存行と別行になってしまう。保存境界でUTC正規形へ
 * 寄せるのは occurredAt / expiresAt / sourceUpdatedAt 側の
 * 仕事である。不正な日付や異常な年代は null にする。
 * ------------------------------------------------------------------
 */
export function isoOrNull(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const t = raw.trim();
  // ------------------
  // Date.parse が繰り上げてしまう実在しない日付を弾く。
  // ------------------
  const datePart = t.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/,
  );
  if (
    datePart &&
    !jstIsoOrNull(
      +datePart[1]!,
      +datePart[2]!,
      +datePart[3]!,
      +(datePart[4] ?? 0),
      +(datePart[5] ?? 0),
      +(datePart[6] ?? 0),
    )
  ) {
    return null;
  }
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return null;
  const year = new Date(ms).getUTCFullYear();
  return year >= 1900 && year <= 2100 ? t : null;
}

/**
 * ------------------------------------------------------------------
 * 気象庁電文の見出し（【...】の中身、または標題）から地域を
 * 取り出す。jma-xml経路とdmdss経路で共有し、同一電文の地域が
 * 経路で食い違って照合できない状態を作らない。電文種別名
 * そのものや発表官署名は地域ではないため null を返す。
 * ------------------------------------------------------------------
 */
export function telegramRegionFromHeadline(
  rawHead: string | null | undefined,
): string | null {
  if (!rawHead) return null;
  const head0 = rawHead.trim();
  if (!head0) return null;
  const volcano = head0.match(/^火山名[　\s]+(\S+?)[　\s]+/);
  if (volcano) return capText(volcano[1]!, 100);
  // ------------------
  // 後発地震注意情報・南海トラフ臨時情報は対象域が地域である。
  // ------------------
  const advisoryArea = head0.match(/^(.+?)後発地震注意情報$/)?.[1];
  if (advisoryArea) return capText(advisoryArea, 100);
  if (head0.startsWith('南海トラフ')) return '南海トラフ';
  // ------------------
  // 電文種別そのものの見出しは地域ではない。
  // ------------------
  if (
    [
      '地震情報',
      '震度速報',
      '震源に関する情報',
      '震源・震度情報',
      '震源・震度に関する情報',
      '長周期地震動に関する観測情報',
      '顕著な地震の震源要素更新のお知らせ',
      '地震回数に関する情報',
      '津波予報',
      '津波警報・注意報・予報',
      '竜巻注意情報',
      '記録的短時間大雨情報',
      '土砂災害警戒情報',
      '潮位情報',
      '台風情報',
      '噴火警報・予報',
      '熱中症警戒アラート',
      '熱中症特別警戒アラート',
      '天気概況',
    ].includes(head0)
  ) {
    return null;
  }
  const head = head0
    .replace(
      /(気象特別警報・警報・注意報|気象警報・注意報|府県週間天気予報|府県天気予報|週間天気予報|天気予報|早期注意情報（明後日まで）|早期注意情報（明々後日以降）|早期注意情報|警報級の可能性（明日まで）|警報級の可能性（明後日以降）|警報級の可能性|気象解説情報.*|気象情報|海上気象|全般海上警報|全般海上予報|土砂災害警戒情報|竜巻注意情報|記録的短時間大雨情報|熱中症特別警戒アラート|熱中症警戒アラート|潮位情報|洪水予報|噴火警戒レベル[0-9０-９]+|に関する情報)$/,
      '',
    )
    .replace(/府県$/, '')
    .trim();
  return head ? capText(head, 100) : null;
}

/*
 * ------------------
 * 同時実行制限
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * 同時実行数制限付き map。1件の失敗で残りを走らせ続けないよう、
 * 最初の失敗で新規着手を止め、進行中のものが終わるのを待ってから
 * その失敗を投げる（未処理の取得がポーリング終了後も残らない）。
 * ------------------------------------------------------------------
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let next = 0;
  let failure: unknown = null;
  async function worker(): Promise<void> {
    while (failure === null && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (err) {
        failure ??= err;
      }
    }
  }
  await Promise.all(Array.from({length: workers}, worker));
  if (failure !== null) throw failure;
  return out;
}

/**
 * ------------------------------------------------------------------
 * 同時実行数制限付きでジョブを実行し、失敗は Error 値として返す
 * （部分失敗を許容する束ね取得用）。着手は止めない。
 * ------------------------------------------------------------------
 */
export async function mapLimitSettled<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<Array<R | Error>> {
  return mapLimit(items, limit, async (item, index) => {
    try {
      return await fn(item, index);
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  });
}

/*
 * ------------------
 * 容量上限付きキャッシュ
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * 件数上限付き LRU キャッシュ。取得で新しさを更新し、上限到達時は
 * 最も古いものから捨てる。無制限に育つプロセス内キャッシュによる
 * メモリリークを防ぐ。
 * ------------------------------------------------------------------
 */
export class BoundedCache<V> {
  private map = new Map<string, V>();

  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  get(key: string): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  delete(key: string): boolean {
    return this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

/*
 * ------------------
 * ログ・保存向けの秘匿化
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * エラーテキストから URL と認証情報らしき値を伏せる。チケット付き
 * URL や Authorization の値がログ・ソース状態へ残らないようにする。
 * ------------------------------------------------------------------
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(?:wss?|https?):\/\/\S+/gi, '[url]')
    .replace(/\b(?:Basic|Bearer)\s+[A-Za-z0-9+/=_-]+/gi, '$1 [redacted]')
    .replace(
      /\b(?:api[_-]?key|token|password|secret|ticket)=[^\s&]+/gi,
      '$1=[redacted]',
    );
}

/**
 * ------------------
 * エラーを秘匿化・切り詰めした1行テキストにする。
 * ------------------
 */
export function safeErrorText(err: unknown, max = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return capText(redactSecrets(message).replace(/\s+/g, ' ').trim(), max);
}
