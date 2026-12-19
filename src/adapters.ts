import type {SourceAdapter} from './adapter.ts';
import {
  bmkgAdapter,
  cwaAdapter,
  emscAdapter,
  gdacsAdapter,
  p2pAdapter,
  ptwcAdapter,
  usgsAdapter,
  wolfxHttpAdapter,
} from './quake-adapters.ts';
import {jmaAdapter, jmaXmlAdapter} from './jma-adapters.ts';
import {
  fdmaAdapter,
  kawabouAdapter,
  soramameAdapter,
  tideAdapter,
  wbgtAdapter,
} from './adapters-env.ts';
import {
  evacPortalAdapter,
  evacYahooAdapter,
  mlitRoadAdapter,
  powerOutageAdapter,
  telecomOutageAdapter,
  xroadAdapter,
} from './adapters-infra.ts';
import {jmaNowcastAdapter, jmaRiskAdapter} from './adapters-tile.ts';
import {hkoAdapter, nowphasAdapter} from './adapters-extra.ts';

/**
 * ------------------------------------------------------------------
 * ポーリングアダプタのレジストリと公開再 export。実装は責務ごとに
 * quake-adapters.ts（地震・津波）、jma-adapters.ts（気象庁）、
 * adapters-env.ts、adapters-infra.ts、adapters-tile.ts、
 * adapters-extra.ts へ分割し、ここでは互換のため名前を束ねる。
 * ------------------------------------------------------------------
 */
export {
  bmkgAdapter,
  cwaAdapter,
  emscAdapter,
  gdacsAdapter,
  p2pAdapter,
  parseWolfx,
  ptwcAdapter,
  usgsAdapter,
  wolfxHttpAdapter,
  P2P_TSUNAMI_LABEL_JA,
} from './quake-adapters.ts';
/**
 * ------------------
 * 気象庁アダプタの再export（実装は jma-adapters.ts）。
 * ------------------
 */
export {jmaAdapter, jmaXmlAdapter, parseJmaXmlFeed} from './jma-adapters.ts';
/**
 * ------------------
 * イベント共通処理の再export（実装は events.ts）。
 * ------------------
 */
export {
  markDeepFetch,
  resetDeepFetchForTest,
  sanitizeEvents,
  shouldDeepFetch,
} from './events.ts';

/**
 * ------------------------------------------------------------
 * 実装済みで既定で実行してよいポーリングアダプタ
 * （OPT_IN_SOURCE_IDS と認証情報の有無に従う）。
 * push 型ソース（wolfx-ws、dmdss）は代わりに ws.ts 経由で実行する。
 * ------------------------------------------------------------
 */
export const IMPLEMENTED_ADAPTERS: readonly SourceAdapter[] = Object.freeze([
  p2pAdapter,
  wolfxHttpAdapter,
  jmaAdapter,
  jmaXmlAdapter,
  kawabouAdapter,
  wbgtAdapter,
  evacPortalAdapter,
  evacYahooAdapter,
  usgsAdapter,
  emscAdapter,
  bmkgAdapter,
  cwaAdapter,
  powerOutageAdapter,
  tideAdapter,
  jmaNowcastAdapter,
  jmaRiskAdapter,
  ptwcAdapter,
  xroadAdapter,
  mlitRoadAdapter,
  soramameAdapter,
  fdmaAdapter,
  telecomOutageAdapter,
  gdacsAdapter,
  nowphasAdapter,
  hkoAdapter,
]);

/**
 * ------------------------------------------------------------------
 * パーサはあるが実エンドポイント／形式が未検証。第3段階で
 * soramame / fdma / telecom-outage の実形式を検証して以来空である。
 * レジストリの形（と明示的 opt-in の意味論）を安定させるため残す。
 * ------------------------------------------------------------------
 */
export const FIXTURE_ADAPTERS: readonly SourceAdapter[] = Object.freeze([]);

/**
 * ------------------------------------------------------------------
 * 実装済みだが ATLAS_SOURCES で明示的に指定されない限り無効。
 * evac-yahoo / soramame / telecom-outage / power-outage / bmkg /
 * evac-portal / mlit-road は、上流条件が再配布ライセンスを認め
 * ない、再利用を制限する、または確認できなかったため、運用者が
 * 理解した上で opt-in しなければならない。nowphas は出典表示付きで
 * 再配布可だが、サイトは定期的な自動収集を控えるよう求めている
 * ため、有効化は運用者の判断である。ソース別の確認は
 * docs/data-sources.md を参照。
 * ------------------------------------------------------------------
 */
export const OPT_IN_SOURCE_IDS: readonly string[] = Object.freeze([
  'evac-yahoo',
  'soramame',
  'telecom-outage',
  'power-outage',
  'bmkg',
  'evac-portal',
  'mlit-road',
  'nowphas',
  // xroad は観測のみでイベントを生成しないため既定無効。
  'xroad',
]);

/**
 * ------------------
 * WebSocket トランスポート（ws.ts）が扱う push 型ソース。
 * ------------------
 */
export const WS_SOURCE_IDS: readonly string[] = Object.freeze([
  'wolfx-ws',
  'dmdss',
]);

/**
 * ------------------
 * 実装済み・フィクスチャ両レジストリから id でアダプタを探す。
 * ------------------
 */
export function adapterById(id: string): SourceAdapter | null {
  return (
    [...IMPLEMENTED_ADAPTERS, ...FIXTURE_ADAPTERS].find(a => a.id === id) ??
    null
  );
}
