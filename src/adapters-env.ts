import type {SourceAdapter} from './adapter.ts';
import {kawabouAdapter} from './env-river.ts';
import {soramameAdapter, tideAdapter, wbgtAdapter} from './env-weather.ts';
import {fdmaAdapter} from './env-fdma.ts';

/**
 * ------------------------------------------------------------------
 * 環境・観測ソースの公開再 export。実装は責務ごとに
 * env-river.ts（川の防災情報）、env-weather.ts（WBGT・潮位・
 * そらまめくん）、env-fdma.ts（消防庁）へ分割する。
 * ------------------------------------------------------------------
 */
export {kawabouAdapter} from './env-river.ts';
/**
 * ------------------
 * 環境・観測アダプタの再export（実装は env-weather.ts）。
 * ------------------
 */
export {soramameAdapter, tideAdapter, wbgtAdapter} from './env-weather.ts';
/**
 * ------------------
 * 消防庁アダプタの再export（実装は env-fdma.ts）。
 * ------------------
 */
export {fdmaAdapter} from './env-fdma.ts';

/**
 * ------------------
 * 環境・観測アダプタ一覧。レジストリ構築に使う。
 * ------------------
 */
export const ENV_ADAPTERS: readonly SourceAdapter[] = Object.freeze([
  kawabouAdapter,
  wbgtAdapter,
  tideAdapter,
  soramameAdapter,
  fdmaAdapter,
]);
