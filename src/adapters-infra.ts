/**
 * ------------------------------------------------------------------
 * インフラアダプタの公開再 export。実装は責務ごとに
 * infra-evac.ts（避難）、infra-telecom.ts（通信）、
 * infra-road.ts（道路）、infra-power.ts（停電）へ分割する。
 * 部分失敗ポリシー: 1スコープの失敗はそのスコープだけを除外し、
 * 全スコープ失敗時のみアダプタが失敗する。
 * ------------------------------------------------------------------
 */
export {decodeHtmlEntities} from './shared.ts';
/**
 * ------------------
 * 避難情報アダプタの再export（実装は infra-evac.ts）。
 * ------------------
 */
export {
  evacLevelFromCategory,
  evacPortalAdapter,
  evacYahooAdapter,
} from './infra-evac.ts';
/**
 * ------------------
 * 通信障害アダプタの再export（実装は infra-telecom.ts）。
 * ------------------
 */
export {telecomOutageAdapter} from './infra-telecom.ts';
/**
 * ------------------
 * 道路情報アダプタの再export（実装は infra-road.ts）。
 * ------------------
 */
export {
  mlitRoadAdapter,
  xroadAdapter,
  xroadLatestTimeCode,
} from './infra-road.ts';
/**
 * ------------------
 * 停電情報アダプタの再export（実装は infra-power.ts）。
 * ------------------
 */
export {powerOutageAdapter} from './infra-power.ts';
