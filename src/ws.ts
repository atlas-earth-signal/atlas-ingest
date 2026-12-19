import type {
  AtlasEvent,
  EventInput,
  Lifecycle,
  Logger,
  SourceState,
  Store,
} from '@atlas-earth-signal/earth-signal-core';
import {classifyError} from './adapter.ts';
import {capText, safeErrorText as redactErrorText} from './shared.ts';
import {parseWolfx, sanitizeEvents} from './adapters.ts';
import {
  DMDSS_CREDENTIAL_KEY,
  parseDmdssClassifications,
  parseDmdssMessage,
  requestDmdssSocketUrl,
} from './adapters-tile.ts';

/**
 * ------------------------------------------------------------------
 * push 型ソース（wolfx-ws、dmdss）向け WebSocket トランスポート。
 * ポーリング用 Scheduler とは分離する。WsSourceClient 1つが
 * ソース1つの常時接続を所有する。
 *
 * - 指数 backoff + jitter で再接続する（1s -> 60s、+/-20%）。backoff 系列がリセットされる
 *   のは接続が stableSec（既定60s）安定した後だけで、接続中は
 *   stableSec ごとに安定状態を再記録する。
 * - health は既存イベントを解決・期限切れにすることなく接続状態を
 *   反映する。
 *   - 一度も確立していない（接続／チケット失敗）: health は
 *     "unknown"（"error" ではない。ソースについてはまだ何も分からず、
 *     従来どおり失敗は consecutiveFailures に数えない）。
 *   - 確立後に切断: health は "error"、失敗を1回数える
 *     （切断は失敗した fetch 1回と等価）。
 *   - open: health は "ok"。受信した全メッセージ（heartbeat/ping
 *     を含む）が生存証拠として lastSuccessAt を更新する。
 *   - 認証情報なし（resolveUrl が null を返す）: health は
 *     "disabled"。クライアントは接続せず待機して再確認する。
 *   - チケット要求が 401/403 で拒否: health は "error"、
 *     AUTH_CONFIG_ERROR と長い固定待機（既定3600s）により、不正な
 *     キーを連打しない。
 * - 受信メッセージは定義の handleMessage を通り、次に sanitize ->
 *   store.upsertEvent -> 変化なし以外の遷移に対する onTransition へ
 *   進む。重複除去は core の fingerprint に任せる。
 * - 無音検出。定義が silenceTimeoutMs を宣言し、その間にメッセージが
 *   来なければソケットを閉じて再接続する。wolfx はアプリレベルの
 *   heartbeat を毎分送るため、そこでは180s（heartbeat 3回欠落）を
 *   使う。dmdata の ping 間隔は未確認のため、dmdss では既定で無効。
 * - URL と認証情報は決して記録・保存しない。エラーテキストはログや
 *   source_state に届く前に URL を伏せる（dmdata のチケット URL は
 *   秘密である）。
 *
 * 統合例（server/main.ts、親が実施）:
 *
 *   const wsClients = createDefaultWsClients({
 *     store,
 *     credentials: { ATLAS_DMDSS_API_KEY: config.dmdssApiKey },
 *     classifications: parseDmdssClassifications(env.ATLAS_DMDSS_CLASSIFICATIONS),
 *     logger: createLogger('ingest-ws'),
 *     onTransition: (event, transition) => {
 *       delivery.enqueue(event, transition);
 *       hub.publish("event", { transition, event: publicEventDto(event) });
 *     },
 *   });
 *   for (const client of wsClients) client.start();
 *   // 終了時: for (const client of wsClients) client.stop();
 *
 * wsClients はポーリングアダプタと同じ方法で
 * config.enabledSources / client.sourceId により絞り込む。認証情報の
 * ない dmdss は単に待機する（health "disabled"）ため、常時起動
 * しても安全である。
 * ------------------------------------------------------------------
 */

/**
 * ------------------
 * クライアントが必要とする最小限の WebSocket 表面。テスト用に注入可能。
 * ------------------
 */
export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(
    type: 'message',
    listener: (event: {data: unknown}) => void,
  ): void;
  addEventListener(
    type: 'close',
    listener: (event: {code?: number; reason?: string}) => void,
  ): void;
  addEventListener(
    type: 'error',
    listener: (event: {message?: string}) => void,
  ): void;
}

/**
 * ------------------
 * WebSocket生成の差し替え口。テストではモックを注入する。
 * ------------------
 */
export type WebSocketFactory = (url: string) => WsLike;

const defaultFactory: WebSocketFactory = url =>
  new WebSocket(url) as unknown as WsLike;

/**
 * ------------------
 * 受信メッセージ1件の処理結果。返信・保存・切断の指示を含む。
 * ------------------
 */
export interface WsMessageResult {
  events: EventInput[];
  /**
   * ------------------
   * 同じソケットへ送り返すテキスト（例: dmdata の pong）。
   * ------------------
   */
  reply?: string;
  /**
   * ------------------
   * 生メッセージを永続化する（イベントが生成された場合は既定で true）。
   * ------------------
   */
  saveRaw?: boolean;
  /**
   * ------------------
   * セッションを閉じて再接続する（例: dmdata のエラーメッセージ）。
   * ------------------
   */
  close?: boolean;
  closeReason?: string;
}

/**
 * ------------------
 * WebSocketソース定義。接続先解決とメッセージ変換を担う。
 * ------------------
 */
export interface WsSourceDefinition {
  id: string;
  /**
   * -----------------------------------------------------------------
   * 接続先 URL を解決する。接続せず待機するには null を返す
   * （認証情報なし）。認証失敗では `status` 401/403 を持つエラーを
   * 投げる（長い固定リトライ待機）。
   * -----------------------------------------------------------------
   */
  resolveUrl(): Promise<string | null>;
  /**
   * ------------------
   * テキストメッセージ1件を変換する。heartbeat/ping 処理はここにある。
   * ------------------
   */
  handleMessage(text: string): WsMessageResult;
  /**
   * ------------------
   * この期間メッセージが来なければ閉じて再接続する。
   * ------------------
   */
  silenceTimeoutMs?: number | null;
}

/**
 * ------------------
 * WsSourceClient の依存と再接続パラメータ。未指定時は既定値を使う。
 * ------------------
 */
export interface WsClientOptions {
  store: Store;
  definition: WsSourceDefinition;
  logger: Logger;
  onTransition?: (
    event: AtlasEvent,
    transition: Lifecycle,
    ctx?: {initialSync: boolean; duplicateOf?: string | null},
  ) => void;
  webSocketFactory?: WebSocketFactory;
  random?: () => number;
  now?: () => Date;
  /**
   * ------------------
   * 注入可能な待機（テスト用）。wake 経由で stop() が呼ばれたら早期に解決しなければならない。
   * ------------------
   */
  sleep?: (ms: number) => Promise<void>;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  jitterRatio?: number;
  stableMs?: number;
  connectTimeoutMs?: number;
  credentialWaitMs?: number;
  authWaitMs?: number;
}

/**
 * ------------------
 * 再接続 backoff の初期値（ミリ秒）。失敗ごとに倍化する。
 * ------------------
 */
export const WS_BACKOFF_INITIAL_MS = 1_000;
/**
 * ------------------
 * 再接続 backoff の上限（ミリ秒）。
 * ------------------
 */
export const WS_BACKOFF_MAX_MS = 60_000;
/**
 * ------------------
 * backoff に加える jitter の割合（±20%）。同時再接続を散らす。
 * ------------------
 */
export const WS_JITTER_RATIO = 0.2;
/**
 * ------------------
 * この期間接続が安定したら backoff の試行回数を戻す（ミリ秒）。
 * ------------------
 */
export const WS_STABLE_MS = 60_000;
/**
 * ------------------
 * 接続確立までの上限（ミリ秒）。超えたら切って再接続する。
 * ------------------
 */
export const WS_CONNECT_TIMEOUT_MS = 15_000;
/**
 * ------------------
 * 認証情報未設定時の再確認間隔（ミリ秒）。接続は試みない。
 * ------------------
 */
export const WS_CREDENTIAL_WAIT_MS = 60_000;
/**
 * ------------------
 * 認証拒否（401/403）時の待機（ミリ秒）。短間隔で叩き続けない。
 * ------------------
 */
export const WS_AUTH_WAIT_MS = 3_600_000;

/**
 * ------------------
 * +/- jitterRatio の jitter 付き指数 backoff（attempt は0から）。
 * ------------------
 */
export function backoffDelayMs(
  attempt: number,
  opts: {initialMs?: number; maxMs?: number; jitterRatio?: number} = {},
  random: () => number = Math.random,
): number {
  const clampMs = (v: number | undefined, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
  const initial = clampMs(opts.initialMs, WS_BACKOFF_INITIAL_MS);
  const max = Math.max(initial, clampMs(opts.maxMs, WS_BACKOFF_MAX_MS));
  const jitter =
    typeof opts.jitterRatio === 'number' && Number.isFinite(opts.jitterRatio)
      ? Math.min(1, Math.max(0, opts.jitterRatio))
      : WS_JITTER_RATIO;
  const safeAttempt = Number.isFinite(attempt)
    ? Math.min(30, Math.max(0, Math.floor(attempt)))
    : 0;
  const r = random();
  const safeRandom = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const base = Math.min(max, initial * 2 ** safeAttempt);
  return Math.max(0, base * (1 + jitter * (2 * safeRandom - 1)));
}

function safeErrorText(err: unknown): string {
  return redactErrorText(err);
}

const MAX_WS_MESSAGE_CHARS = 8 * 1024 * 1024;

type SessionOutcome =
  | 'established'
  | 'not-established'
  | 'auth-error'
  | 'no-credential'
  | 'stopped';

/**
 * ------------------
 * WebSocket常時接続クライアント。再接続・無音検出・保存を担う。
 * ------------------
 */
export class WsSourceClient {
  readonly sourceId: string;
  private stopped = false;
  private running: Promise<void> | null = null;
  private attempt = 0;
  private activeSocket: WsLike | null = null;
  private wakeSleep: (() => void) | null = null;

  private readonly opts: WsClientOptions;

  constructor(opts: WsClientOptions) {
    this.opts = opts;
    this.sourceId = opts.definition.id;
  }

  start(): void {
    if (this.running) return;
    this.stopped = false;
    const running = this.runLoop()
      .catch(err => {
        this.opts.logger.error('ws client loop failed', {
          source: this.sourceId,
          error: safeErrorText(err),
        });
      })
      .finally(() => {
        // ------------------
        // 停止後に再 start() できるよう実行中参照を解放する。
        // ------------------
        if (this.running === running) this.running = null;
      });
    this.running = running;
  }

  stop(): void {
    this.stopped = true;
    this.wakeSleep?.();
    try {
      this.activeSocket?.close();
    } catch {
      // ------------------
      // 既に終了処理中。何もしない。
      // ------------------
    }
  }

  /**
   * ------------------
   * ループが完全に停止したら解決する（テスト／正常終了用）。
   * ------------------
   */
  async waitStopped(): Promise<void> {
    await this.running;
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  private sleep(rawMs: number): Promise<void> {
    const ms = Number.isFinite(rawMs) ? Math.max(0, rawMs) : 0;
    if (this.opts.sleep) {
      // ------------------
      // カスタム sleep（テスト用）でも stop() に気付く必要があるため競合させる。
      // ------------------
      return Promise.race([
        this.opts.sleep(ms),
        new Promise<void>(resolve => {
          this.wakeSleep = resolve;
        }),
      ]).finally(() => {
        this.wakeSleep = null;
      });
    }
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        this.wakeSleep = null;
        resolve();
      }, ms);
      timer.unref?.();
      this.wakeSleep = () => {
        clearTimeout(timer);
        this.wakeSleep = null;
        resolve();
      };
    });
  }

  private saveState(patch: Partial<SourceState>): void {
    const current = this.opts.store.getSourceState(this.sourceId);
    this.opts.store.saveSourceState({
      ...current,
      ...patch,
      sourceId: this.sourceId,
    });
  }

  private async runLoop(): Promise<void> {
    const {logger} = this.opts;
    while (!this.stopped) {
      const outcome = await this.runSession();
      if (this.stopped || outcome === 'stopped') break;
      if (outcome === 'no-credential') {
        await this.sleep(this.opts.credentialWaitMs ?? WS_CREDENTIAL_WAIT_MS);
        continue;
      }
      if (outcome === 'auth-error') {
        await this.sleep(this.opts.authWaitMs ?? WS_AUTH_WAIT_MS);
        continue;
      }
      const delay = backoffDelayMs(
        this.attempt,
        {
          initialMs: this.opts.backoffInitialMs,
          maxMs: this.opts.backoffMaxMs,
          jitterRatio: this.opts.jitterRatio,
        },
        this.opts.random,
      );
      this.attempt += 1;
      logger.info('ws reconnect scheduled', {
        source: this.sourceId,
        delayMs: Math.round(delay),
        attempt: this.attempt,
      });
      await this.sleep(delay);
    }
  }

  private async runSession(): Promise<SessionOutcome> {
    const {definition, logger} = this.opts;
    let url: string | null;
    try {
      url = await definition.resolveUrl();
    } catch (err) {
      const errorClass = classifyError(err);
      const status = (err as {status?: number})?.status;
      if (status === 401 || status === 403) {
        const state = this.opts.store.getSourceState(this.sourceId);
        this.saveState({
          health: 'error',
          lastAttemptAt: this.now().toISOString(),
          consecutiveFailures: state.consecutiveFailures + 1,
          lastErrorClass: errorClass,
          lastError: safeErrorText(err),
        });
        logger.warn('ws ticket request rejected (auth)', {
          source: this.sourceId,
          status,
        });
        return 'auth-error';
      }
      this.recordConnectFailure(err, errorClass);
      return 'not-established';
    }
    if (this.stopped) return 'stopped';
    if (url === null) {
      this.saveState({
        health: 'disabled',
        lastAttemptAt: this.now().toISOString(),
        lastErrorClass: null,
        lastError: 'credential not configured',
      });
      logger.info('ws waiting: credential not configured', {
        source: this.sourceId,
      });
      return 'no-credential';
    }
    return this.connectAndConsume(url);
  }

  /**
   * ------------------
   * 接続確立前の失敗。health は "unknown" のまま。
   * ------------------
   */
  private recordConnectFailure(
    err: unknown,
    errorClass = classifyError(err),
  ): void {
    this.saveState({
      health: 'unknown',
      lastAttemptAt: this.now().toISOString(),
      lastErrorClass: errorClass,
      lastError: safeErrorText(err),
    });
    this.opts.logger.warn('ws connect failed', {
      source: this.sourceId,
      errorClass,
    });
  }

  private connectAndConsume(url: string): Promise<SessionOutcome> {
    const {definition, logger, store} = this.opts;
    return new Promise<SessionOutcome>(resolve => {
      let socket: WsLike;
      try {
        socket = (this.opts.webSocketFactory ?? defaultFactory)(url);
      } catch (err) {
        this.recordConnectFailure(err);
        resolve('not-established');
        return;
      }
      this.activeSocket = socket;
      let established = false;
      let finished = false;
      let lastActivityAt = Date.now();
      const timers: ReturnType<typeof setInterval>[] = [];
      let errorGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let lastSuccessSavedAt = 0;
      let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(
        () => {
          if (!established) {
            logger.warn('ws connect timed out', {source: this.sourceId});
            finish(
              'not-established',
              new Error(
                'WebSocket接続が時間内に確立しませんでした（再接続します）',
              ),
            );
            try {
              socket.close();
            } catch {
              /*
               * ------------------
               * 接続タイムアウト後の後始末。閉じられなくてもセッションは終了済み。
               * ------------------
               */
            }
          }
        },
        this.opts.connectTimeoutMs ?? WS_CONNECT_TIMEOUT_MS,
      );
      connectTimer.unref?.();

      const finish = (outcome: SessionOutcome, err?: unknown) => {
        if (finished) return;
        finished = true;
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = null;
        if (errorGraceTimer) clearTimeout(errorGraceTimer);
        errorGraceTimer = null;
        for (const timer of timers) clearInterval(timer);
        if (this.activeSocket === socket) this.activeSocket = null;
        if (this.stopped) {
          resolve('stopped');
          return;
        }
        if (outcome === 'established') {
          // -----------------------------------------------------------
          // 生存セッション後の切断は失敗した fetch 1回として数える。
          // 既存イベントはそのまま残す。
          // -----------------------------------------------------------
          const state = store.getSourceState(this.sourceId);
          this.saveState({
            health: 'error',
            lastAttemptAt: this.now().toISOString(),
            consecutiveFailures: state.consecutiveFailures + 1,
            lastErrorClass: err ? classifyError(err) : 'NETWORK_ERROR',
            lastError: err ? safeErrorText(err) : 'websocket connection closed',
          });
          logger.warn('ws disconnected', {source: this.sourceId});
        } else if (outcome === 'not-established' && err) {
          this.recordConnectFailure(err);
        }
        resolve(outcome);
      };

      socket.addEventListener('open', () => {
        // ------------------
        // 二重 open でタイマーを増やさない。
        // ------------------
        if (finished || established) return;
        established = true;
        lastActivityAt = Date.now();
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = null;
        const nowIso = this.now().toISOString();
        this.saveState({
          health: 'ok',
          lastAttemptAt: nowIso,
          lastSuccessAt: nowIso,
          lastErrorClass: null,
          lastError: null,
        });
        logger.info('ws connected', {source: this.sourceId});
        // ----------------------------------------------------------------
        // 安定監視タイマー。stableMs の連続接続後に backoff 系列を
        // リセットし成功を再記録する。接続中は繰り返し、静かだが
        // 健全なソケットを新鮮に保つ。
        // ----------------------------------------------------------------
        const stableMs = Math.max(10, this.opts.stableMs ?? WS_STABLE_MS);
        const stableTimer = setInterval(() => {
          this.attempt = 0;
          const state = store.getSourceState(this.sourceId);
          this.saveState({
            health: 'ok',
            lastSuccessAt: this.now().toISOString(),
            consecutiveFailures: 0,
            lastItemCount: state.lastItemCount,
          });
        }, stableMs);
        stableTimer.unref?.();
        timers.push(stableTimer);
        const silenceTimeoutMs = definition.silenceTimeoutMs ?? null;
        if (silenceTimeoutMs !== null && silenceTimeoutMs > 0) {
          const checkMs = Math.max(
            10,
            Math.min(30_000, Math.floor(silenceTimeoutMs / 2)),
          );
          const silenceTimer = setInterval(() => {
            if (Date.now() - lastActivityAt > silenceTimeoutMs) {
              logger.warn('ws silence timeout; reconnecting', {
                source: this.sourceId,
                silenceTimeoutMs,
              });
              finish(
                'established',
                new Error(
                  'WebSocketで一定時間メッセージを受信しませんでした（再接続します）',
                ),
              );
              try {
                socket.close();
              } catch {
                /*
                 * ------------------
                 * 無音切断の後始末。閉じられなくても再接続へ進む。
                 * ------------------
                 */
              }
            }
          }, checkMs);
          silenceTimer.unref?.();
          timers.push(silenceTimer);
        }
      });

      socket.addEventListener('message', event => {
        if (finished) return;
        lastActivityAt = Date.now();
        let text: string;
        if (typeof event.data === 'string') {
          text = event.data;
        } else if (event.data instanceof ArrayBuffer) {
          if (event.data.byteLength > MAX_WS_MESSAGE_CHARS) {
            finish(
              'established',
              new Error(
                'WebSocketメッセージが大きすぎます（接続を切って再接続します）',
              ),
            );
            try {
              socket.close();
            } catch {
              /*
               * ------------------
               * 巨大なArrayBuffer受信後の後始末。セッション終了は確定済み。
               * ------------------
               */
            }
            return;
          }
          text = new TextDecoder().decode(event.data);
        } else if (event.data instanceof Uint8Array) {
          if (event.data.byteLength > MAX_WS_MESSAGE_CHARS) {
            finish(
              'established',
              new Error(
                'WebSocketメッセージが大きすぎます（接続を切って再接続します）',
              ),
            );
            try {
              socket.close();
            } catch {
              /*
               * ------------------
               * 巨大なUint8Array受信後の後始末。セッション終了は確定済み。
               * ------------------
               */
            }
            return;
          }
          text = new TextDecoder().decode(event.data);
        } else {
          // -----------------------------------------------------------
          // Blob 等のバイナリは想定外。順序を崩す非同期読み取りは
          // せず、生存証拠としても数えずに無視する。
          // -----------------------------------------------------------
          logger.warn('ws binary message ignored', {source: this.sourceId});
          return;
        }
        if (text.length > MAX_WS_MESSAGE_CHARS) {
          finish(
            'established',
            new Error(
              'WebSocketメッセージが大きすぎます（接続を切って再接続します）',
            ),
          );
          try {
            socket.close();
          } catch {
            /*
             * ------------------
             * 巨大なテキスト受信後の後始末。セッション終了は確定済み。
             * ------------------
             */
          }
          return;
        }
        let result: WsMessageResult;
        try {
          result = definition.handleMessage(text);
        } catch (err) {
          // ------------------
          // 不正な形式のメッセージで接続を落としてはならない。
          // ------------------
          logger.warn('ws message handling failed', {
            source: this.sourceId,
            error: safeErrorText(err),
          });
          return;
        }
        if (
          !result ||
          typeof result !== 'object' ||
          !Array.isArray(result.events)
        ) {
          logger.warn('ws message result invalid', {source: this.sourceId});
          return;
        }
        // -------------------------------------------------------------
        // 正常に処理できたメッセージだけを生存証拠とし、DB 保存は
        // 30秒に1回へ間引く（heartbeat ごとの書き込みを避ける）。
        // -------------------------------------------------------------
        const nowMs = Date.now();
        if (nowMs - lastSuccessSavedAt >= 30_000) {
          lastSuccessSavedAt = nowMs;
          this.saveState({
            health: 'ok',
            lastSuccessAt: this.now().toISOString(),
          });
        }
        if (typeof result.reply === 'string' && result.reply) {
          try {
            socket.send(capText(result.reply, 10_000));
          } catch (err) {
            logger.warn('ws reply failed', {
              source: this.sourceId,
              error: safeErrorText(err),
            });
          }
        }
        const events = sanitizeEvents(result.events);
        if (
          (result.saveRaw ?? events.length > 0) &&
          text.length <= 2 * 1024 * 1024
        ) {
          store.saveRawPayload(
            this.sourceId,
            text,
            'application/json',
            this.now(),
          );
        }
        for (const input of events) {
          let upserted: ReturnType<Store['upsertEvent']>;
          try {
            upserted = store.upsertEvent(input, this.now());
          } catch (err) {
            logger.error('ws event ingest failed', {
              source: this.sourceId,
              error: safeErrorText(err),
            });
            continue;
          }
          if (upserted.transition !== 'unchanged') {
            try {
              this.opts.onTransition?.(upserted.event, upserted.transition, {
                initialSync: false,
                duplicateOf: upserted.incident.duplicateOf,
              });
            } catch (err) {
              logger.error('ws transition hook failed', {
                source: this.sourceId,
                error: safeErrorText(err),
              });
            }
          }
        }
        if (events.length > 0) {
          this.saveState({lastItemCount: events.length});
          const untranslatedTerms = [
            ...new Set(
              events.flatMap(e =>
                Array.isArray(e.metadata?.untranslatedTerms)
                  ? e.metadata.untranslatedTerms.filter(
                      (t): t is string => typeof t === 'string',
                    )
                  : [],
              ),
            ),
          ].slice(0, 50);
          if (untranslatedTerms.length) {
            logger.info('ws ingest untranslated terms', {
              source: this.sourceId,
              untranslatedTerms,
            });
          }
        }
        if (result.close) {
          finish(
            'established',
            new Error(
              capText(
                safeErrorText(
                  result.closeReason ??
                    '相手側のメッセージによりWebSocketを閉じました（再接続します）',
                ),
                200,
              ),
            ),
          );
          try {
            socket.close();
          } catch {
            /*
             * ------------------
             * 相手側指示による切断の後始末。閉じられなくても再接続へ進む。
             * ------------------
             */
          }
        }
      });

      socket.addEventListener('error', event => {
        if (finished) return;
        logger.warn('ws socket error', {
          source: this.sourceId,
          error: safeErrorText(
            event.message ?? 'WebSocketでエラーが発生しました（再接続します）',
          ),
        });
        if (!established) {
          finish(
            'not-established',
            new Error(
              event.message ?? 'WebSocket接続に失敗しました（再接続します）',
            ),
          );
        } else if (!errorGraceTimer) {
          // -----------------------------------------------------------
          // 通常は続く close が確定させる。close が来ない実装でも
          // ゾンビ化しないよう、猶予後にセッションを終える。
          // -----------------------------------------------------------
          errorGraceTimer = setTimeout(() => {
            finish(
              'established',
              new Error(
                event.message ??
                  'WebSocketでエラーが発生しました（再接続します）',
              ),
            );
            try {
              socket.close();
            } catch {
              /*
               * ------------------
               * エラー猶予後の強制終了。閉じられなくてもセッションは終わる。
               * ------------------
               */
            }
          }, 5_000);
          errorGraceTimer.unref?.();
        }
      });

      socket.addEventListener('close', () => {
        finish(
          established ? 'established' : 'not-established',
          established
            ? undefined
            : new Error('WebSocketが開く前に閉じられました（再接続します）'),
        );
      });
    });
  }
}

/*
 * ------------------
 * ソース定義
 * ------------------
 */

export const WOLFX_WS_URL = 'wss://ws-api.wolfx.jp/jma_eew';

/**
 * ------------------------------------------------------------------
 * wolfx-ws。HTTP エンドポイントと同じ JSON。サーバは毎分
 * type="heartbeat" メッセージを送る。取り込むのは type="jma_eew"
 * メッセージのみ（その他は生存証拠のみ）。
 * ------------------------------------------------------------------
 */
export function createWolfxWsDefinition(
  url: string = WOLFX_WS_URL,
): WsSourceDefinition {
  return {
    id: 'wolfx-ws',
    // ------------------
    // 1分ごとの heartbeat を3回欠落
    // ------------------
    silenceTimeoutMs: 180_000,
    resolveUrl: async () => {
      const parsed = new URL(url);
      if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
        throw new Error(
          'Wolfx WebSocket のURLが不正です（設定を確認してください）',
        );
      }
      return url;
    },
    handleMessage(text) {
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        return {events: []};
      }
      if (
        !data ||
        typeof data !== 'object' ||
        (data as {type?: unknown}).type !== 'jma_eew'
      ) {
        return {events: []};
      }
      return {events: parseWolfx(text, 'wolfx-ws')};
    },
  };
}

/**
 * ------------------
 * dmdata WebSocket接続の任意指定。認証情報は接続試行ごとに読む。
 * ------------------
 */
export interface DmdssWsOptions {
  /**
   * ------------------
   * 環境変数形式キーによる認証情報検索。ATLAS_DMDSS_API_KEY を読む。
   * ------------------
   */
  credentials?: Record<string, string | null>;
  /**
   * ------------------
   * 認証情報を上書きする。（再）接続試行のたびに呼ばれる。
   * ------------------
   */
  apiKeyProvider?: () => string | null | undefined;
  classifications?: readonly string[];
  fetchFn?: typeof fetch;
  userAgent?: string;
  silenceTimeoutMs?: number | null;
}

/**
 * ------------------------------------------------------------------
 * dmdss（dmdata.jp）。各（再）接続ではまず POST /v2/socket
 * （Basic 認証、キーをユーザー名とする）で新しいソケットを作成し、
 * 返されたチケット付き URL へ接続する。認証情報がなければ
 * クライアントは待機し接続しない。type=ping には type=pong と
 * 同じ pingId で応答する。type=data 電文は parseDmdssMessage で
 * 変換する。type=error メッセージはセッションを終了させ、
 * クライアントは新しいチケットで再接続する。
 * ------------------------------------------------------------------
 */
export function createDmdssWsDefinition(
  opts: DmdssWsOptions = {},
): WsSourceDefinition {
  const classifications =
    opts.classifications ?? parseDmdssClassifications(null);
  return {
    id: 'dmdss',
    // ---------------------------------------------------------------
    // dmdata の ping 間隔は未確認。呼び出し側が opt-in しない限り
    // 無音検出は無効のままにする。
    // ---------------------------------------------------------------
    silenceTimeoutMs: opts.silenceTimeoutMs ?? null,
    async resolveUrl() {
      const apiKey = opts.apiKeyProvider
        ? opts.apiKeyProvider()
        : opts.credentials?.[DMDSS_CREDENTIAL_KEY];
      if (!apiKey) return null;
      return requestDmdssSocketUrl({
        apiKey,
        classifications,
        fetchFn: opts.fetchFn,
        userAgent: opts.userAgent,
      });
    },
    handleMessage(text) {
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        return {events: []};
      }
      const msg = (data && typeof data === 'object' ? data : {}) as Record<
        string,
        unknown
      >;
      switch (msg.type) {
        case 'ping': {
          const pingId =
            typeof msg.pingId === 'string'
              ? capText(msg.pingId, 128)
              : typeof msg.pingId === 'number' && Number.isFinite(msg.pingId)
                ? msg.pingId
                : null;
          return {events: [], reply: JSON.stringify({type: 'pong', pingId})};
        }
        case 'data':
          return {events: parseDmdssMessage(text), saveRaw: true};
        case 'error': {
          const detail = (msg.error as {message?: unknown} | undefined)
            ?.message;
          return {
            events: [],
            close: true,
            closeReason:
              typeof detail === 'string' && detail
                ? `dmdata error message: ${detail}`.slice(0, 200)
                : 'dmdata error message received',
          };
        }
        // ------------------
        // start とその他全ては生存証拠のみ
        // ------------------
        default:
          return {events: []};
      }
    },
  };
}

/**
 * ------------------
 * 既定WebSocketクライアント群の生成指定。definition は内部で決める。
 * ------------------
 */
export interface DefaultWsClientsOptions extends Omit<
  WsClientOptions,
  'definition'
> {
  credentials?: Record<string, string | null>;
  classifications?: readonly string[];
  fetchFn?: typeof fetch;
  userAgent?: string;
}

/**
 * ------------------
 * 起動可能な push ソース2件（dmdss は認証情報なしでは待機する）。
 * ------------------
 */
export function createDefaultWsClients(
  opts: DefaultWsClientsOptions,
): WsSourceClient[] {
  const {credentials, classifications, fetchFn, userAgent, ...clientOpts} =
    opts;
  return [
    new WsSourceClient({...clientOpts, definition: createWolfxWsDefinition()}),
    new WsSourceClient({
      ...clientOpts,
      definition: createDmdssWsDefinition({
        credentials,
        classifications,
        fetchFn,
        userAgent,
      }),
    }),
  ];
}
