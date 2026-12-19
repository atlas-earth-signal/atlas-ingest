import type {EventInput} from '@atlas-earth-signal/earth-signal-core';
import {jstIsoOrNull} from './shared.ts';

/**
 * ------------------
 * アダプタ取得時の文脈。時刻と認証情報は呼び出し側が注入する。
 * ------------------
 */
export interface FetchContext {
  fetchFn: typeof fetch;
  now: Date;
  /**
   * ------------------
   * 環境変数形式キーによるソース認証情報（例: ATLAS_CWA_API_KEY）。
   * ------------------
   */
  credentials: Record<string, string | null>;
  userAgent: string;
}

/**
 * ------------------
 * 取得した生ペイロード。本文と Content-Type をそのまま保持する。
 * ------------------
 */
export interface RawPayload {
  body: string;
  contentType: string | null;
}

/**
 * -----------------------------------------------------------------
 * active-set ポーリングで実際に読めた範囲。終了判定に使う
 * （sources.ts の activeSet と Store.closeMissingActiveSetEvents 参照）。
 * - scopes: 今回正常に読めたスコープキー。イベントは自身のものを
 *   metadata.scopeKey に持つ。null はソース全体が単一スコープを
 *   意味する。閉じてよいのは読めたスコープ内のイベントだけ。
 * - complete: ソースの終了判定対象スコープを全て読めた。
 *   その場合に限り scopeKey のないイベントも閉じてよい。
 * - truncated: アダプタがリスト上限に達したため不在は何も証明
 *   しない。終了判定は全面的に抑止する。
 * parseActiveSet が coverage=null を返すのは「今回のポーリングでは
 * 不在を判定できない」（例: オフシーズンのデータなし）という意味で、
 * 全て問題なしを意味することは決してない。
 * -----------------------------------------------------------------
 */
export interface ActiveSetCoverage {
  scopes: string[] | null;
  complete: boolean;
  truncated?: boolean;
  /* -------------------------------------------------------------
     部分失敗の記録。複数事業者・複数系統を束ねるソースで、一部が
     読めなくても他が正常に流れた場合に、読めなかった範囲を
     「不明」として残す。scheduler はこれをソース状態の lastError
     に記録し、運用ステータスで問題として表面化させる。読めた
     スコープの終了判定は通常どおり行う。
     ------------------------------------------------------------- */
  partialErrors?: string[];
}

/**
 * ------------------------------------------------------------------
 * 外部ソース1つにつきアダプタ1つ。
 * fetch() は生ペイロードを取得し、parse() はイベントへ正規化する。
 * parse() は純粋で、fixture でテスト可能でなければならない。
 * active-set ソースはさらに parseActiveSet() を実装し、同じ
 * イベントに加えて実際に読めた coverage を返す。scheduler は
 * それを優先し、その場合に限り不在イベントを閉じてよい。
 * parse() は通常のイベント一覧のまま（再処理・fixture 用）で、
 * それ自体が終了判定を引き起こしてはならない。
 * ------------------------------------------------------------------
 */
export interface SourceAdapter {
  id: string;
  pollIntervalSec: number;
  requiresCredential: boolean;
  credentialKey?: string;
  fetch(ctx: FetchContext): Promise<RawPayload>;
  parse(raw: string): EventInput[];
  parseActiveSet?(raw: string): {
    events: EventInput[];
    coverage: ActiveSetCoverage | null;
  };
}

/**
 * ------------------
 * 運用分類用のエラーコード。表示文ではなく機械可読な値である。
 * ------------------
 */
export type ErrorClass =
  | 'SOURCE_ERROR'
  | 'NETWORK_ERROR'
  | 'SOURCE_RATE_LIMIT'
  | 'AUTH_CONFIG_ERROR'
  | 'FORMAT_ERROR'
  | 'ATLAS_INTERNAL';

/**
 * ------------------
 * 提供元の形式を認識できない失敗。FORMAT_ERROR に分類される。
 * ------------------
 */
export class SourceFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceFormatError';
  }
}

/**
 * ------------------
 * HTTP ステータスを持つ取得エラー（Retry-After を含む）。
 * ------------------
 */
export class SourceHttpError extends Error {
  status: number;
  retryAfterSec: number | null;

  constructor(status: number, retryAfterSec: number | null = null) {
    super(
      `提供元が HTTP ${status} を返しました（提供元の状態を確認してください）`,
    );
    this.name = 'SourceHttpError';
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

/**
 * ------------------------------------------------------------------
 * エラーを運用分類へ写す。タイムアウト（AbortSignal.timeout の
 * TimeoutError / AbortError）はネットワーク障害であり、内部エラー
 * ではない。内部エラー扱いだと失敗回数が進まず、サーキット
 * ブレーカーが永遠に開かない。
 * ------------------------------------------------------------------
 */
export function classifyError(err: unknown): ErrorClass {
  if (err instanceof SourceFormatError) return 'FORMAT_ERROR';
  if (err instanceof SyntaxError) return 'FORMAT_ERROR';
  const name = (err as {name?: unknown})?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'NETWORK_ERROR';
  const status = (err as {status?: unknown})?.status;
  if (typeof status === 'number' && Number.isInteger(status)) {
    if (status === 401 || status === 403) return 'AUTH_CONFIG_ERROR';
    if (status === 429) return 'SOURCE_RATE_LIMIT';
    if (status >= 400 && status < 600) return 'SOURCE_ERROR';
  }
  // ------------------
  // fetch の失敗
  // ------------------
  if (err instanceof TypeError) return 'NETWORK_ERROR';
  return 'ATLAS_INTERNAL';
}

/*
 * ------------------
 * 安全な外部取得（サイズ上限・リダイレクト検証）
 * ------------------
 */

/**
 * ------------------
 * テキスト取得の既定上限。巨大応答でメモリを枯らさない。
 * ------------------
 */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/**
 * ------------------
 * 安全な外部取得の任意指定。未指定時は既定の上限と方法を使う。
 * ------------------
 */
export interface FetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  method?: string;
  body?: string;
}

/**
 * ------------------------------------------------------------------
 * 取得先 URL の検証。http/https のみ、資格情報埋め込みなし、
 * ループバック・プライベート・リンクローカル等の非公開宛先は拒否
 * する。外部データ由来の URL（詳細ページ、PDF、リダイレクト先）が
 * 内部ネットワークへ到達する SSRF を防ぐ。DNS 再解決による
 * すり替えまでは fetch の性質上防げないため、宛先は固定ホストの
 * アダプタ側検証と併用する。
 * ------------------------------------------------------------------
 */
export function assertPublicHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SourceFormatError(
      '取得先URLを解釈できませんでした（URLの設定を確認してください）',
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SourceFormatError(
      `取得先URLのスキーム ${url.protocol} は許可されていません（http/https を指定してください）`,
    );
  }
  if (url.username || url.password) {
    throw new SourceFormatError(
      '取得先URLに認証情報を埋め込むことはできません（認証情報は設定から渡してください）',
    );
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    throw new SourceFormatError(
      '取得先URLのホストは公開宛先ではありません（内部宛先への取得は拒否します）',
    );
  }
  if (isPrivateIpLiteral(host)) {
    throw new SourceFormatError(
      '取得先URLのホストは公開宛先ではありません（内部宛先への取得は拒否します）',
    );
  }
  return url;
}

/**
 * ------------------
 * IP リテラルが非公開レンジかどうか。
 * ------------------
 */
function isPrivateIpLiteral(host: string): boolean {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some(n => n > 255)) return true;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (host.includes(':')) {
    const h = host.toLowerCase();
    return (
      h === '::' ||
      h === '::1' ||
      h.startsWith('fe8') ||
      h.startsWith('fe9') ||
      h.startsWith('fea') ||
      h.startsWith('feb') ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('::ffff:127.') ||
      h.startsWith('::ffff:10.') ||
      h.startsWith('::ffff:192.168.')
    );
  }
  return false;
}

/**
 * ------------------
 * Retry-After ヘッダ（秒数または HTTP 日付）を秒へ写す。
 * ------------------
 */
function retryAfterSec(res: Response, now: Date): number | null {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds), 3600);
  }
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(0, Math.ceil((at - now.getTime()) / 1000)), 3600);
}

/**
 * ------------------
 * 応答本文を上限付きで読み切る。超過は形式エラー。
 * ------------------
 */
async function readBodyCapped(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new SourceFormatError(
      `提供元の応答が大きすぎます（${declared} バイト、上限 ${maxBytes} バイト）`,
    );
  }
  if (!res.body) {
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength > maxBytes) {
      throw new SourceFormatError(
        '提供元の応答が大きすぎます（上限を超えたため読み取りを中止しました）',
      );
    }
    return data;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SourceFormatError(
          `提供元の応答が大きすぎます（上限 ${maxBytes} バイトを超えました）`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface FetchedBytes {
  data: Uint8Array;
  contentType: string | null;
  status: number;
}

/**
 * ------------------------------------------------------------------
 * リダイレクトを手動で辿る取得。移動先ごとに公開 URL 検証を行い、
 * オリジンが変わる場合は Authorization / Cookie を落とす（認証
 * 情報の漏出防止）。タイムアウトはリダイレクトと本文読み取りを
 * 通した全体に掛かる。404 等の扱いを呼び出し側に残すため、
 * ok でない応答も本文を読まずに返せるよう status を含める。
 * ------------------------------------------------------------------
 */
export async function fetchBytesWithPolicy(
  ctx: FetchContext,
  rawUrl: string,
  headers: Record<string, string> = {},
  options: FetchOptions & {allowStatuses?: readonly number[]} = {},
): Promise<FetchedBytes> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const signal = AbortSignal.timeout(timeoutMs);
  let url = assertPublicHttpUrl(rawUrl);
  let currentHeaders: Record<string, string> = {
    'User-Agent': ctx.userAgent,
    ...headers,
  };
  let method = options.method ?? 'GET';
  let body = options.body;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await ctx.fetchFn(url.toString(), {
      method,
      headers: currentHeaders,
      body,
      signal,
      redirect: 'manual',
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECTS) {
        throw new SourceHttpError(res.status, retryAfterSec(res, ctx.now));
      }
      const next = assertPublicHttpUrl(new URL(location, url).toString());
      if (next.origin !== url.origin) {
        currentHeaders = Object.fromEntries(
          Object.entries(currentHeaders).filter(
            ([name]) => !/^(authorization|cookie)$/i.test(name),
          ),
        );
      }
      if (
        res.status === 303 ||
        ((res.status === 301 || res.status === 302) &&
          method !== 'GET' &&
          method !== 'HEAD')
      ) {
        method = 'GET';
        body = undefined;
        currentHeaders = Object.fromEntries(
          Object.entries(currentHeaders).filter(
            ([name]) => !/^content-type$/i.test(name),
          ),
        );
      }
      url = next;
      continue;
    }
    if (!res.ok && !(options.allowStatuses ?? []).includes(res.status)) {
      const retry = retryAfterSec(res, ctx.now);
      await res.body?.cancel().catch(() => undefined);
      throw new SourceHttpError(res.status, retry);
    }
    const data =
      res.ok || (options.allowStatuses ?? []).includes(res.status)
        ? await readBodyCapped(res, maxBytes)
        : new Uint8Array();
    return {
      data,
      contentType: res.headers.get('content-type'),
      status: res.status,
    };
  }
  throw new SourceFormatError(
    '提供元のリダイレクトが多すぎます（取得先の設定を確認してください）',
  );
}

/**
 * ------------------
 * テキスト取得（上限・リダイレクト検証・Retry-After 付き）。
 * ------------------
 */
export async function fetchText(
  ctx: FetchContext,
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 20_000,
  options: Omit<FetchOptions, 'timeoutMs'> = {},
): Promise<RawPayload> {
  const {data, contentType} = await fetchBytesWithPolicy(ctx, url, headers, {
    ...options,
    timeoutMs,
  });
  return {body: new TextDecoder().decode(data), contentType};
}

/**
 * ------------------
 * バイナリ取得（タイル PNG・PDF 用）。
 * ------------------
 */
export async function fetchBytes(
  ctx: FetchContext,
  url: string,
  headers: Record<string, string> = {},
  options: FetchOptions = {},
): Promise<Uint8Array> {
  const {data} = await fetchBytesWithPolicy(ctx, url, headers, options);
  return data;
}

/*
 * ------------------
 * 外部値の絞り込み
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * 数値への絞り込み。文字列は十進表記（末尾 km 付き可）のみ受け付け、
 * "0x10" や "12abc" のような曖昧な表記は数値にしない。
 * ------------------------------------------------------------------
 */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v
      .trim()
      .replace(/\s*km$/i, '')
      .trim();
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * ------------------
 * 空でない文字列だけを通し、前後の空白を落とす。
 * ------------------
 */
export function str(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

/* ------------------
   UTC 正規形。ミリ秒が0のときは付けない（既存の Z 表記行と
   同じ形にし、公開DTOの見た目を変えない）。
   ------------------ */
function canonicalIso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}

/**
 * ------------------------------------------------------------------
 * epoch（秒またはミリ秒）・日時文字列を ISO 8601 へ写す。
 * 解釈できない文字列や異常な年代はそのまま通さず null にする
 * （不正な occurredAt が保存・比較を壊すのを防ぐ）。
 * ------------------------------------------------------------------
 */
export function epochToIso(v: unknown): string | null {
  const n = num(v);
  if (n === null) {
    const s = str(v);
    if (!s) return null;
    const ms = Date.parse(s);
    if (Number.isNaN(ms)) return null;
    const year = new Date(ms).getUTCFullYear();
    // ------------------
    // 表記（+09:00 / Z / 小数秒の桁）が経路ごとに違うと、
    // 保存後の文字列比較・並び順が実時刻と食い違う。
    // UTC の正規形へ寄せてから返す。
    // ------------------
    return year >= 1900 && year <= 2100 ? canonicalIso(ms) : null;
  }
  const ms = Math.abs(n) > 10_000_000_000 ? n : n * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const year = d.getUTCFullYear();
  return year >= 1900 && year <= 2100 ? d.toISOString() : null;
}

/**
 * ----------------------------------------------------------------
 * オフセットなしの JST タイムスタンプ（P2P/Wolfx の
 * "2026/12/12 00:37:24.699" や "2026-12-12 10:00:00"）を、UTC の
 * ISO 8601 正規形へ正規化する。そのまま保存すると利用側に UTC と
 * 解釈され、イベントが9時間未来へずれる。+09:00 付きのまま保存
 * しても、Z 表記の行と混在すると文字列比較・並び順が実時刻と
 * 食い違う（アーカイブの日時検索から漏れる実測があった）ため、
 * オフセット付き入力も含めて全て UTC 正規形へ寄せる。
 * 実在しない日付・解釈できない値は null にする
 * （不正な時刻を保存しない）。
 * ----------------------------------------------------------------
 */
export function normalizeJstTimestamp(
  raw: string | null | undefined,
): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const t = raw.trim();
  const m = t.match(
    /^(\d{4})[/-](\d{2})[/-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?$/,
  );
  if (m) {
    const base = jstIsoOrNull(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
    if (!base) return null;
    const withFraction = m[7]
      ? base.replace(/:(\d{2})\+09:00$/, `:$1${m[7]}+09:00`)
      : base;
    return canonicalIso(Date.parse(withFraction));
  }
  const dateOnly = t.match(/^(\d{4})[/-](\d{2})[/-](\d{2})$/);
  if (dateOnly) {
    const base = jstIsoOrNull(+dateOnly[1]!, +dateOnly[2]!, +dateOnly[3]!);
    return base ? canonicalIso(Date.parse(base)) : null;
  }
  // ------------------
  // オフセット付きでも実在しない日付は通さない。
  // ------------------
  const datePart = t.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/,
  );
  if (
    datePart &&
    !jstIsoOrNull(
      +datePart[1]!,
      +datePart[2]!,
      +datePart[3]!,
      +datePart[4]!,
      +datePart[5]!,
      +(datePart[6] ?? 0),
    )
  ) {
    return null;
  }
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return null;
  const year = new Date(ms).getUTCFullYear();
  return year >= 1900 && year <= 2100 ? canonicalIso(ms) : null;
}

/**
 * ------------------
 * JSON 解析（巨大入力と構文異常を形式エラーにする）。
 * ------------------
 */
export function parseJson(raw: string): unknown {
  if (raw.length > 64 * 1024 * 1024) {
    throw new SourceFormatError(
      '提供元のJSON応答が大きすぎます（上限を超えたため解析しませんでした）',
    );
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new SourceFormatError(
      '提供元の応答をJSONとして解釈できませんでした（形式変更の疑いがあります）',
    );
  }
}
