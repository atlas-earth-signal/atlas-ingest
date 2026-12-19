/**
 * ------------------------------------------------------------------
 * タイル／dmdss の公開再 export。実装は tile-png.ts（PNG・幾何）、
 * tile-adapters.ts（雷・キキクル）、dmdss.ts（dmdata）へ分割する。
 * ------------------------------------------------------------------
 */
export {
  LIGHTNING_COLOR_LEVELS,
  LIGHTNING_LEVEL_NAMES,
  parseTargetTimes,
  pngMaxLevel,
  pngPixelLevels,
  RISK_COLOR_LEVELS,
  RISK_LEVEL_NAMES,
  TILE_SIZE,
  TILE_ZOOM,
  tileCenterLatLon,
  tileCoords,
  tilePrefectureLevels,
  time14ToIso,
} from './tile-png.ts';
/**
 * ------------------
 * タイルフレーム型の再export（実装は tile-png.ts）。
 * ------------------
 */
export type {TileFrame} from './tile-png.ts';
/**
 * ------------------
 * 雷・キキクルアダプタの再export（実装は tile-adapters.ts）。
 * ------------------
 */
export {
  fetchTileMaxLevels,
  jmaNowcastAdapter,
  jmaRiskAdapter,
} from './tile-adapters.ts';
/**
 * ------------------
 * タイル最大レベル型の再export（実装は tile-adapters.ts）。
 * ------------------
 */
export type {TileMaxLevel} from './tile-adapters.ts';
/**
 * ------------------
 * dmdata連携の再export（実装は dmdss.ts）。
 * ------------------
 */
export {
  buildDmdssSocketRequest,
  decodeDmdssBody,
  DMDSS_ALL_CLASSIFICATIONS,
  DMDSS_API_BASE,
  DMDSS_CLASSIFICATIONS_KEY,
  DMDSS_CREDENTIAL_KEY,
  DMDSS_DEFAULT_CLASSIFICATIONS,
  dmdssDataMessageToEvent,
  parseDmdssClassifications,
  parseDmdssMessage,
  requestDmdssSocketUrl,
  tsunamiStatusFromComment,
} from './dmdss.ts';
/**
 * ------------------
 * dmdataソケット型の再export（実装は dmdss.ts）。
 * ------------------
 */
export type {DmdssSocketOptions} from './dmdss.ts';
