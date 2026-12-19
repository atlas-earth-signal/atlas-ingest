import {
  canonicalKind,
  fingerprint,
  recordUntranslatedTerms,
} from '@atlas-earth-signal/earth-signal-core';
import type {
  EventInput,
  LocalizedText,
} from '@atlas-earth-signal/earth-signal-core';
import {normalizeJstTimestamp} from './adapter.ts';
import {
  capText,
  depthOrNull,
  latitudeOrNull,
  longitudeOrNull,
  magnitudeOrNull,
} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * イベント共通処理。ローカライズ用 metadata、過去地震の深掘り取得の
 * 間隔管理、保存直前の最終検証（sanitizeEvents）を集約する。
 * ------------------------------------------------------------------
 */

/**
 * ------------------------------------------------------------------
 * 外国語アダプタで共有するローカライズ管理。正規化時点で日本語
 * テキストを title/region/body に入れる（console、配信、速報画像、
 * ダイジェストが全て一致するように）。原文そのものと未翻訳用語は
 * metadata に入れ、公開 DTO は除外し管理 DTO は公開する。未翻訳
 * 用語は辞書保守のためプロセス全体でも数える。
 * ------------------------------------------------------------------
 */
export function localizationMeta(
  original: Record<string, unknown>,
  localized: (LocalizedText | null | undefined)[],
): Record<string, unknown> {
  const untranslated = [
    ...new Set(localized.flatMap(l => l?.untranslated ?? [])),
  ];
  recordUntranslatedTerms(untranslated);
  return {original, untranslatedTerms: untranslated};
}

/**
 * ------------------
 * 海外地震向け本文文（速報補足は言い換えの重複を落とす）。
 * ------------------
 */
export function quakeBodyJa(
  regionJa: string | null,
  depthKm: number | null,
): string | null {
  if (!regionJa) return null;
  return depthKm !== null
    ? `震源地は${regionJa}、深さは約${Math.round(depthKm)}kmです。`
    : `震源地は${regionJa}です。`;
}

/**
 * ------------------------------------------------------------------
 * 過去地震の定期深掘り取得。通常ポーリングは直近分だけを軽く取り、
 * 起動直後と1時間ごとに履歴の深い範囲まで取り直して、停止中や
 * 初期同期で欠けた過去分を補完する。上流負荷を抑えるため深掘りは
 * ソースごとに1時間に1回までとし、失敗時は次回ポーリングで再試行
 * できるよう成功時刻は取得成功後にだけ進める。
 * ------------------------------------------------------------------
 */
const DEEP_FETCH_INTERVAL_MS = 3600_000;
const deepFetchLastAt = new Map<string, number>();
/**
 * ------------------
 * 過去地震の深掘り取得をしてよい時刻か判定する（間隔制限）。
 * ------------------
 */
export function shouldDeepFetch(sourceId: string, now: Date): boolean {
  const last = deepFetchLastAt.get(sourceId);
  return last === undefined || now.getTime() - last >= DEEP_FETCH_INTERVAL_MS;
}
/**
 * ------------------
 * 深掘り取得の実施時刻を記録し、次回まで間隔を空ける。
 * ------------------
 */
export function markDeepFetch(sourceId: string, now: Date): void {
  deepFetchLastAt.set(sourceId, now.getTime());
}
/**
 * ------------------
 * 深掘り取得の間隔記録を空にする（テスト用）。
 * ------------------
 */
export function resetDeepFetchForTest(): void {
  deepFetchLastAt.clear();
}

/*
 * ------------------
 * 保存直前の最終検証
 * ------------------
 */

const SEVERITIES = new Set(['info', 'low', 'medium', 'high', 'critical']);
const MAX_EVENTS_PER_BATCH = 50_000;

/**
 * ------------------------------------------------------------------
 * metadata を再帰的に無害化する。深さ・件数・文字列長に上限を設け、
 * 有限でない数値、関数、__proto__ 等の危険なキーを落とす。外部
 * データ由来の巨大・循環し得る構造が DB と配信へそのまま入らない
 * ようにする（循環参照は WeakSet で検出して落とす）。
 * ------------------------------------------------------------------
 */
function sanitizeMetadataValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return capText(value, 4000);
  if (typeof value !== 'object' || depth >= 6) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value
        .slice(0, 2000)
        .map(item => sanitizeMetadataValue(item, depth + 1, seen))
        .filter(item => item !== undefined);
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      const clean = sanitizeMetadataValue(item, depth + 1, seen);
      if (clean !== undefined) out[key.slice(0, 100)] = clean;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * -----------------------------------------------------------------
 * 保存直前の最終検証。kind が正規でないイベントを落とし、全経路で
 * オフセットなし JST タイムスタンプを正規化し、不正な日付・座標・
 * マグニチュード・深さを null にし、文字列と metadata に上限を
 * 設ける。同一バッチ内の同一イベント（fingerprint 一致）は最後の
 * ものを残し、二重 upsert と遷移の往復を防ぐ。
 * -----------------------------------------------------------------
 */
export function sanitizeEvents(events: EventInput[]): EventInput[] {
  if (!Array.isArray(events)) return [];
  const byFingerprint = new Map<string, EventInput>();
  for (const raw of events.slice(0, MAX_EVENTS_PER_BATCH)) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = canonicalKind(raw.kind);
    if (!kind || typeof raw.sourceId !== 'string' || !raw.sourceId) continue;
    const title =
      typeof raw.title === 'string' && raw.title.trim()
        ? capText(raw.title.trim(), 300)
        : '防災情報';
    const occurredAt = normalizeJstTimestamp(
      typeof raw.occurredAt === 'string' ? raw.occurredAt : null,
    );
    let expiresAt = normalizeJstTimestamp(
      typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
    );
    if (
      expiresAt &&
      occurredAt &&
      Date.parse(expiresAt) <= Date.parse(occurredAt)
    ) {
      expiresAt = null;
    }
    const latitude = latitudeOrNull(raw.latitude);
    const longitude = longitudeOrNull(raw.longitude);
    const externalId =
      typeof raw.externalId === 'string' && raw.externalId.trim()
        ? capText(raw.externalId.trim(), 512)
        : null;
    const event: EventInput = {
      ...raw,
      kind,
      title,
      externalId,
      body:
        typeof raw.body === 'string' && raw.body.trim()
          ? capText(raw.body, 8000)
          : null,
      region:
        typeof raw.region === 'string' && raw.region.trim()
          ? capText(raw.region.trim(), 200)
          : null,
      severity:
        raw.severity && SEVERITIES.has(raw.severity) ? raw.severity : undefined,
      state: raw.state === 'resolved' ? 'resolved' : 'active',
      magnitude: magnitudeOrNull(raw.magnitude),
      depthKm: depthOrNull(raw.depthKm),
      latitude: latitude !== null && longitude !== null ? latitude : null,
      longitude: latitude !== null && longitude !== null ? longitude : null,
      occurredAt,
      expiresAt,
      metadata:
        raw.metadata && typeof raw.metadata === 'object'
          ? (sanitizeMetadataValue(raw.metadata, 0, new WeakSet()) as Record<
              string,
              unknown
            >)
          : {},
    };
    byFingerprint.set(fingerprint(event), event);
  }
  return [...byFingerprint.values()];
}
