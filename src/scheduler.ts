import {fingerprint} from '@atlas-earth-signal/earth-signal-core';
import type {
  AtlasEvent,
  Lifecycle,
  Logger,
  Store,
} from '@atlas-earth-signal/earth-signal-core';
import {classifyError} from './adapter.ts';
import type {
  ActiveSetCoverage,
  FetchContext,
  SourceAdapter,
} from './adapter.ts';
import {sanitizeEvents} from './adapters.ts';
import {mapLimit, safeErrorText} from './shared.ts';
import {sourceMeta} from './sources.ts';

/**
 * ------------------
 * 1ソース分の取得結果。失敗理由と閉じた件数を運用表示へ渡す。
 * ------------------
 */
export interface IngestResult {
  sourceId: string;
  ok: boolean;
  skipped?: 'circuit-open' | 'not-due' | 'no-credential' | 'in-flight';
  itemCount: number;
  transitions: {event: AtlasEvent; transition: Lifecycle}[];
  /**
   * ------------------
   * 今回のポーリングで active-set の不在により閉じたイベント。
   * ------------------
   */
  closedCount?: number;
  /**
   * ------------------
   * 部分失敗（読めなかった範囲）。成功ポーリングでも残る。
   * ------------------
   */
  partialErrors?: string[];
  /**
   * ------------------
   * 今回のポーリングで終了判定を保留した理由（保留した場合）。
   * ------------------
   */
  closureHeld?: 'sudden-drop' | 'truncated' | 'no-coverage' | 'disabled';
  errorClass?: string;
}

/**
 * ------------------
 * 遷移フックへ渡す文脈。初回同期と重複抑制の判断材料になる。
 * ------------------
 */
export interface TransitionContext {
  initialSync: boolean;
  /**
   * ---------------------------------------------------------
   * 大量終了（例: 災害の終息、アップグレード後の同一性形式の
   * 整理）は集約して配信し、即時復旧通知の連発には決してしない。
   * ---------------------------------------------------------
   */
  aggregateOnly?: boolean;
  /**
   * ------------------
   * この主イベント id の経路間重複。配信を抑止する。
   * ------------------
   */
  duplicateOf?: string | null;
}

/**
 * ------------------
 * Scheduler の依存と任意指定。store とアダプタ一覧は必須である。
 * ------------------
 */
export interface SchedulerOptions {
  store: Store;
  adapters: SourceAdapter[];
  credentials: Record<string, string | null>;
  logger: Logger;
  fetchFn?: typeof fetch;
  userAgent?: string;
  /**
   * ------------------------------------------------------------------
   * 変化なし以外の全遷移で呼ばれる（配信フック）。
   * initialSync はソースの初回成功 fetch を示し、その遷移は新規発生
   * ではなく既存の滞留分である。
   * ------------------------------------------------------------------
   */
  onTransition?: (
    event: AtlasEvent,
    transition: Lifecycle,
    ctx: TransitionContext,
  ) => void;
  /**
   * ------------------
   * Active-set 終了判定のキルスイッチ（ATLAS_ACTIVE_SET_CLOSURE）。既定は有効。
   * ------------------
   */
  activeSetClosure?: boolean;
  /**
   * ------------------
   * 成功した fetch のたびに呼ばれる（初回同期ダイジェスト送出フック）。
   * ------------------
   */
  onSourceSync?: (sourceId: string, initialSync: boolean, now: Date) => void;
  random?: () => number;
  /**
   * ------------------
   * runDue で同時に取得するソース数の上限。既定4。
   * ------------------
   */
  maxConcurrent?: number;
}

/**
 * ---------------------------------------------------------------
 * 急減ガード。リストが前回ポーリングの項目数の半分未満に縮んだ
 * 場合（かつ前回数が意味を持つほど大きかった場合）、終了判定を
 * 1ポーリング保留する。本物の大量復旧なら次の一貫したポーリングで
 * 閉じる。スコープ判定をすり抜けた形式変更や部分取得には、有効な
 * イベントを大量解決する代わりに回復するポーリングを1回与える。
 * ---------------------------------------------------------------
 */
export const ACTIVE_SET_DROP_MIN_PREVIOUS = 20;
/**
 * ------------------
 * 急減ガードの比率。前回件数のこの割合未満なら終了判定を保留する。
 * ------------------
 */
export const ACTIVE_SET_DROP_RATIO = 0.5;
/**
 * ------------------
 * 1ポーリングでこの件数を超える終了はダイジェストとして配信する。
 * ------------------
 */
export const ACTIVE_SET_MASS_CLOSURE = 20;

const MAX_BACKOFF_SEC = 3600;
const CIRCUIT_THRESHOLD = 5;
const CIRCUIT_OPEN_SEC = 900;
const MAX_RAW_PAYLOAD_CHARS = 64 * 1024 * 1024;

/**
 * ------------------------------------------------------------------
 * jitter、指数 backoff、サーキットブレーカー付きポーリング scheduler。
 * 失敗した fetch はソース不調（"unknown"）として記録し、「イベント
 * なし」には決してしない。既存イベントを解決・期限切れにしては
 * ならず、復旧通知も引き起こしてはならない。
 *
 * 同じソースの並行実行は行わない（遷移の二重配信と状態の競合を
 * 防ぐ）。runDue はソース間だけを上限付きで並行化し、遅いソースが
 * 緊急地震速報のような速報経路を塞がないようにする。配信フックの
 * 例外は取り込み自体の失敗にしない（イベントは保存済みであり、
 * 失敗扱いにすると次回 unchanged で遷移が失われる）。
 * ------------------------------------------------------------------
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = new Set<string>();
  /*
   * ------------------
   * 起動後の初回ポーリングは初期同期として扱う。版更新で
   * ハッシュ判定が変わると既存イベントが一斉に「更新」に
   * なり、過去情報が再配信される事故を防ぐ。
   * ------------------
   */
  private syncedSources = new Set<string>();
  private tickRunning: Promise<IngestResult[]> | null = null;

  private readonly opts: SchedulerOptions;

  constructor(opts: SchedulerOptions) {
    this.opts = opts;
  }

  private ctx(now: Date): FetchContext {
    return {
      fetchFn: this.opts.fetchFn ?? fetch,
      now,
      credentials: this.opts.credentials,
      userAgent:
        this.opts.userAgent ?? 'ATLAS/2.0 (disaster information aggregator)',
    };
  }

  private random01(): number {
    const value = (this.opts.random ?? Math.random)();
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5;
  }

  private pollIntervalSec(adapter: SourceAdapter): number {
    const value = adapter.pollIntervalSec;
    return Number.isFinite(value) && value >= 5 ? value : 300;
  }

  private emitTransition(
    event: AtlasEvent,
    transition: Lifecycle,
    ctx: TransitionContext,
  ): void {
    try {
      this.opts.onTransition?.(event, transition, ctx);
    } catch (err) {
      this.opts.logger.error('ingest transition hook failed', {
        source: event.sourceId,
        transition,
        error: safeErrorText(err),
      });
    }
  }

  async runSource(
    adapter: SourceAdapter,
    now = new Date(),
    force = false,
  ): Promise<IngestResult> {
    if (this.inFlight.has(adapter.id)) {
      return {
        sourceId: adapter.id,
        ok: false,
        skipped: 'in-flight',
        itemCount: 0,
        transitions: [],
      };
    }
    this.inFlight.add(adapter.id);
    try {
      return await this.runSourceOnce(adapter, now, force);
    } finally {
      this.inFlight.delete(adapter.id);
    }
  }

  private async runSourceOnce(
    adapter: SourceAdapter,
    now: Date,
    force: boolean,
  ): Promise<IngestResult> {
    const {store, logger} = this.opts;
    const state = store.getSourceState(adapter.id);
    if (
      adapter.requiresCredential &&
      adapter.credentialKey &&
      !this.opts.credentials[adapter.credentialKey]
    ) {
      return {
        sourceId: adapter.id,
        ok: false,
        skipped: 'no-credential',
        itemCount: 0,
        transitions: [],
      };
    }
    const dueAt = (value: string | null): number | null => {
      if (!value) return null;
      const ms = Date.parse(value);
      return Number.isNaN(ms) ? null : ms;
    };
    const circuitUntil = dueAt(state.circuitOpenUntil);
    if (!force && circuitUntil !== null && circuitUntil > now.getTime()) {
      return {
        sourceId: adapter.id,
        ok: false,
        skipped: 'circuit-open',
        itemCount: 0,
        transitions: [],
      };
    }
    const nextRun = dueAt(state.nextRunAt);
    if (!force && nextRun !== null && nextRun > now.getTime()) {
      return {
        sourceId: adapter.id,
        ok: false,
        skipped: 'not-due',
        itemCount: 0,
        transitions: [],
      };
    }
    try {
      const raw = await adapter.fetch(this.ctx(now));
      if (
        typeof raw?.body !== 'string' ||
        raw.body.length > MAX_RAW_PAYLOAD_CHARS
      ) {
        throw new Error(
          '取得したペイロードがないか大きすぎます（保存せずに失敗として記録します）',
        );
      }
      store.saveRawPayload(adapter.id, raw.body, raw.contentType, now);
      const activeSet = sourceMeta(adapter.id)?.activeSet ?? null;
      let coverage: ActiveSetCoverage | null = null;
      let parsedEvents;
      if (activeSet && adapter.parseActiveSet) {
        const parsed = adapter.parseActiveSet(raw.body);
        parsedEvents = parsed.events;
        coverage = normalizeCoverage(parsed.coverage);
      } else {
        parsedEvents = adapter.parse(raw.body);
      }
      if (!Array.isArray(parsedEvents)) {
        throw new Error(
          'アダプタの解析結果がイベント配列ではありません（アダプタ実装を確認してください）',
        );
      }
      const events = sanitizeEvents(parsedEvents);
      const initialSync =
        state.lastSuccessAt === null || !this.syncedSources.has(adapter.id);
      this.syncedSources.add(adapter.id);
      const transitions: IngestResult['transitions'] = [];
      for (const input of events) {
        const {event, transition, incident} = store.upsertEvent(input, now);
        if (transition !== 'unchanged') {
          transitions.push({event, transition});
          this.emitTransition(event, transition, {
            initialSync,
            duplicateOf: incident.duplicateOf,
          });
        }
      }
      // -----------------------------------------------------------
      // Active-set 終了判定。正常に読めたリストにない＝終了。
      // fetch/parse の失敗はここに決して到達しない（下の catch が
      // 不調を記録し何も閉じない）。部分取得では実際に読めた
      // スコープ内だけを閉じる。
      // -----------------------------------------------------------
      let closedCount = 0;
      let closureHeld: IngestResult['closureHeld'];
      if (activeSet) {
        if (this.opts.activeSetClosure === false) {
          closureHeld = 'disabled';
        } else if (!coverage) {
          closureHeld = 'no-coverage';
        } else if (coverage.truncated) {
          closureHeld = 'truncated';
        } else if (
          state.lastItemCount !== null &&
          state.lastItemCount >= ACTIVE_SET_DROP_MIN_PREVIOUS &&
          events.length < state.lastItemCount * ACTIVE_SET_DROP_RATIO
        ) {
          closureHeld = 'sudden-drop';
          logger.warn('active-set closure held: sudden item drop', {
            source: adapter.id,
            previousItems: state.lastItemCount,
            items: events.length,
          });
        } else {
          const present = new Set(events.map(e => fingerprint(e)));
          const closed = store.closeMissingActiveSetEvents({
            sourceId: adapter.id,
            kinds: activeSet.kinds,
            presentFingerprints: present,
            scopes: coverage.scopes,
            complete: coverage.complete,
            truncated: coverage.truncated,
            closure: activeSet.closure,
            now,
          });
          closedCount = closed.length;
          const transition: Lifecycle =
            activeSet.closure === 'resolved' ? 'recovered' : 'expired';
          const aggregateOnly = closed.length > ACTIVE_SET_MASS_CLOSURE;
          for (const event of closed) {
            transitions.push({event, transition});
            this.emitTransition(event, transition, {
              initialSync,
              aggregateOnly,
            });
          }
          if (closed.length) {
            logger.info('active-set closure', {
              source: adapter.id,
              closed: closed.length,
              closure: activeSet.closure,
              aggregateOnly,
            });
          }
        }
      }
      try {
        this.opts.onSourceSync?.(adapter.id, initialSync, now);
      } catch (err) {
        logger.error('ingest source-sync hook failed', {
          source: adapter.id,
          error: safeErrorText(err),
        });
      }
      const jitter = 1 + (this.random01() - 0.5) * 0.2;
      /* -----------------------------------------------------------
         部分失敗は成功として扱う（読めた範囲は更新・終了判定済み）
         が、読めなかった範囲を不明として記録に残す。health は ok
         のまま、lastError に残して運用ステータスで表面化させる。
         ----------------------------------------------------------- */
      const partialErrors = coverage?.partialErrors ?? [];
      if (partialErrors.length) {
        logger.warn('ingest partial failure', {
          source: adapter.id,
          partialErrors,
        });
      }
      store.saveSourceState({
        sourceId: adapter.id,
        health: 'ok',
        lastAttemptAt: now.toISOString(),
        lastSuccessAt: now.toISOString(),
        consecutiveFailures: 0,
        lastErrorClass: partialErrors.length ? 'PARTIAL_ERROR' : null,
        lastError: partialErrors.length
          ? safeErrorText(partialErrors.join('; '))
          : null,
        nextRunAt: new Date(
          now.getTime() + this.pollIntervalSec(adapter) * jitter * 1000,
        ).toISOString(),
        circuitOpenUntil: null,
        lastItemCount: events.length,
      });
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
      logger.info('ingest ok', {
        source: adapter.id,
        items: events.length,
        transitions: transitions.length,
        ...(untranslatedTerms.length ? {untranslatedTerms} : {}),
      });
      return {
        sourceId: adapter.id,
        ok: true,
        itemCount: events.length,
        transitions,
        closedCount,
        closureHeld,
        ...(partialErrors.length ? {partialErrors} : {}),
      };
    } catch (err) {
      const errorClass = classifyError(err);
      // ------------------
      // 内部エラーはソースの不調として数えない。
      // ------------------
      const failures =
        errorClass === 'ATLAS_INTERNAL'
          ? state.consecutiveFailures
          : state.consecutiveFailures + 1;
      const exponential = Math.min(
        this.pollIntervalSec(adapter) * 2 ** Math.min(failures, 6),
        MAX_BACKOFF_SEC,
      );
      const retryAfter = (err as {retryAfterSec?: unknown})?.retryAfterSec;
      const backoffSec =
        typeof retryAfter === 'number' &&
        Number.isFinite(retryAfter) &&
        retryAfter > 0
          ? Math.min(Math.max(exponential, retryAfter), MAX_BACKOFF_SEC)
          : exponential;
      const jitter = 1 + this.random01() * 0.5;
      const circuitOpen = failures >= CIRCUIT_THRESHOLD;
      store.saveSourceState({
        ...state,
        health: 'error',
        lastAttemptAt: now.toISOString(),
        consecutiveFailures: failures,
        lastErrorClass: errorClass,
        lastError: safeErrorText(err),
        nextRunAt: new Date(
          now.getTime() + backoffSec * jitter * 1000,
        ).toISOString(),
        circuitOpenUntil: circuitOpen
          ? new Date(now.getTime() + CIRCUIT_OPEN_SEC * 1000).toISOString()
          : null,
      });
      logger.warn('ingest failed', {source: adapter.id, errorClass, failures});
      return {
        sourceId: adapter.id,
        ok: false,
        itemCount: 0,
        transitions: [],
        errorClass,
      };
    }
  }

  async runDue(now = new Date()): Promise<IngestResult[]> {
    if (this.tickRunning) return this.tickRunning;
    const unique = [
      ...new Map(this.opts.adapters.map(a => [a.id, a])).values(),
    ];
    const run = mapLimit(unique, this.opts.maxConcurrent ?? 4, adapter =>
      this.runSource(adapter, now),
    );
    this.tickRunning = run;
    try {
      return await run;
    } finally {
      if (this.tickRunning === run) this.tickRunning = null;
    }
  }

  start(intervalMs = 5000): void {
    if (this.timer) return;
    const tick = () => {
      void this.runDue().catch(err =>
        this.opts.logger.error('scheduler tick failed', {
          error: safeErrorText(err),
        }),
      );
    };
    tick();
    this.timer = setInterval(tick, Math.max(250, intervalMs));
    (this.timer as {unref?: () => void}).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * ------------------
   * 実行中の tick が終わるまで待つ（正常終了用）。
   * ------------------
   */
  async waitIdle(): Promise<void> {
    await this.tickRunning?.catch(() => undefined);
  }
}

/**
 * ------------------------------------------------------------------
 * アダプタが返した coverage を検証・正規化する。スコープは文字列
 * のみ・重複なし・上限付き、部分失敗は秘匿化した短い文字列のみ。
 * 形が壊れていれば「判定できない」として null にし、閉じない。
 * ------------------------------------------------------------------
 */
function normalizeCoverage(
  coverage: ActiveSetCoverage | null | undefined,
): ActiveSetCoverage | null {
  if (!coverage || typeof coverage !== 'object') return null;
  if (coverage.scopes !== null && !Array.isArray(coverage.scopes)) return null;
  const scopes =
    coverage.scopes === null
      ? null
      : [
          ...new Set(
            coverage.scopes
              .filter((s): s is string => typeof s === 'string' && s.length > 0)
              .map(s => s.slice(0, 200)),
          ),
        ].slice(0, 1000);
  const partialErrors = Array.isArray(coverage.partialErrors)
    ? [
        ...new Set(
          coverage.partialErrors
            .filter(
              (s): s is string => typeof s === 'string' && s.trim() !== '',
            )
            .map(s => safeErrorText(s, 200)),
        ),
      ].slice(0, 20)
    : [];
  return {
    scopes,
    complete: coverage.complete === true,
    ...(coverage.truncated === true ? {truncated: true} : {}),
    ...(partialErrors.length ? {partialErrors} : {}),
  };
}
