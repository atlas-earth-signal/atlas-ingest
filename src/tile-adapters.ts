import {
  japanPrefectures,
  prefectureAt,
} from '@atlas-earth-signal/earth-signal-core';
import type {
  EventInput,
  Kind,
  Severity,
} from '@atlas-earth-signal/earth-signal-core';
import {
  fetchBytesWithPolicy,
  fetchText,
  num,
  parseJson,
  SourceFormatError,
  SourceHttpError,
  str,
} from './adapter.ts';
import type {FetchContext, RawPayload, SourceAdapter} from './adapter.ts';
import {arr, mapLimit, numInRange, obj, PREFECTURE_NAMES} from './shared.ts';
import type {Obj} from './shared.ts';
import {
  JMATILE_BASE,
  LIGHTNING_COLOR_LEVELS,
  LIGHTNING_LEVEL_NAMES,
  parseTargetTimes,
  pngMaxLevel,
  RISK_COLOR_LEVELS,
  RISK_LEVEL_NAMES,
  tileCenterLatLon,
  tileCoords,
  tilePrefectureLevels,
  TILE_ZOOM,
} from './tile-png.ts';

/**
 * ------------------------------------------------------------------
 * 雷ナウキャスト／キキクル危険度分布アダプタ。404 タイルは
 * 未公開（レベル0）、その他の失敗はフレーム全体を失敗させる。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * タイル取得
 * ------------------
 */

export interface TileMaxLevel {
  element: string;
  x: number;
  y: number;
  maxLevel: number;
  /**
   * ------------------
   * ピクセル位置からの都道府県別最大レベル（risk のみ）。
   * ------------------
   */
  prefLevels?: Record<string, number>;
}

const TILE_CONCURRENCY = 10;
const TILE_TIMEOUT_MS = 15_000;

/**
 * ------------------------------------------------------------------
 * フレームの全タイルを取得し（従来どおり同時実行数制限付き）、
 * 要素／タイル別最大レベルを返す。404＝未公開タイル＝レベル0。
 * その他の失敗はフレームを中止する。全てを形式
 * エラーで包むのではなく、scheduler が分類できるよう（429/403/...）
 * HTTP ステータスをエラーに保持する。
 * ------------------------------------------------------------------
 */
export async function fetchTileMaxLevels(
  ctx: FetchContext,
  urlFor: (element: string, x: number, y: number) => string,
  colorLevels: Record<number, number>,
  elements: readonly string[] = [''],
  withPrefectureLevels = false,
): Promise<TileMaxLevel[]> {
  for (const element of elements) {
    if (element !== '' && !/^[A-Za-z0-9_-]{1,32}$/.test(element)) {
      throw new SourceFormatError(
        'タイル要素の指定が不正です（要素名を確認してください）',
      );
    }
  }
  const jobs: {element: string; x: number; y: number}[] = [];
  for (const element of elements.slice(0, 10)) {
    for (const {x, y} of tileCoords()) jobs.push({element, x, y});
  }
  // ---------------------------------------------------------------
  // 共通取得ポリシー（公開 URL 検証、リダイレクト検証、サイズ
  // 上限、エラー本文の破棄）を通す。404 だけは未公開タイルとして
  // レベル0にし、それ以外はステータスを保ってフレームを失敗させる。
  // mapLimit は最初の失敗で新規着手を止め、進行中を待ってから投げる。
  // ---------------------------------------------------------------
  return mapLimit(jobs, TILE_CONCURRENCY, async job => {
    let data: Uint8Array;
    try {
      const fetched = await fetchBytesWithPolicy(
        ctx,
        urlFor(job.element, job.x, job.y),
        {},
        {timeoutMs: TILE_TIMEOUT_MS, maxBytes: 2 * 1024 * 1024},
      );
      data = fetched.data;
    } catch (err) {
      if (err instanceof SourceHttpError && err.status === 404) {
        return {...job, maxLevel: 0};
      }
      throw err;
    }
    const maxLevel = pngMaxLevel(data, colorLevels);
    return {
      ...job,
      maxLevel,
      ...(withPrefectureLevels && maxLevel >= 2
        ? {prefLevels: tilePrefectureLevels(data, colorLevels, job.x, job.y)}
        : {}),
    };
  });
}

/**
 * ------------------------------------------------------------------
 * タイルイベントは1フレームのスナップショット。次フレームが新しい
 * external id で置き換えるため、期限がなければ永久に "active" の
 * ままになる。取得後10分（ポーリング2周期）で期限切れにする。
 * 失敗したポーリング1回を乗り切るには十分長く、古いタイルを
 * 見せないには十分短い。（フレーム validtime は既に実時刻より
 * 約10分遅れているため、期限は validtime ではなく取得時刻基準。）
 * ------------------------------------------------------------------
 */
const TILE_EVENT_TTL_MS = 10 * 60_000;

function tileExpiresAt(frame: Obj): string | null {
  const fetched = str(frame.fetchedAtIso);
  const base = fetched
    ? Date.parse(fetched)
    : Date.parse(str(frame.validtimeIso) ?? '');
  return Number.isNaN(base)
    ? null
    : new Date(base + TILE_EVENT_TTL_MS).toISOString();
}

// ------------------------------------------------------------------
// 明示的な severity。core の kind ベース推論では全洪水／土砂タイルが
// "medium"（レベル2注意からレベル5災害切迫まで）に、全雷タイルが
// "info" に平坦化されるため、ここではレベルが severity を決める。
// ------------------------------------------------------------------
const LIGHTNING_SEVERITY: Record<number, Severity> = {
  1: 'info',
  2: 'low',
  3: 'medium',
  4: 'high',
};
const RISK_SEVERITY: Record<number, Severity> = {
  2: 'low',
  3: 'medium',
  4: 'high',
  5: 'critical',
};

const TILE_COORD_KEYS = new Set(tileCoords().map(({x, y}) => `${x},${y}`));

/**
 * ------------------------------------------------------------------
 * バンドル内タイルの検証。座標は対象タイル集合内、レベルは
 * 種別ごとの整数範囲内だけを受け付ける。
 * ------------------------------------------------------------------
 */
function validTile(
  tile: Obj,
  minLevel: number,
  maxLevel: number,
): {x: number; y: number; level: number} | null {
  const x = num(tile.x);
  const y = num(tile.y);
  const level = num(tile.max_level);
  if (
    x === null ||
    y === null ||
    level === null ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(level) ||
    level < minLevel ||
    level > maxLevel ||
    !TILE_COORD_KEYS.has(`${x},${y}`)
  ) {
    return null;
  }
  return {x, y, level};
}

/*
 * ------------------
 * jma-nowcast (雷ナウキャスト)
 * ------------------
 */

/*
 * ------------------
 * フレーム時刻が前回と同じならタイル全件（245枚）を再取得せず
 * 前回結果を返す。気象庁CDNへの負荷を抑える。
 * ------------------
 */
const tileFrameCache = new Map<string, {frameKey: string; body: string}>();

export const jmaNowcastAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'jma-nowcast',
  pollIntervalSec: 300,
  requiresCredential: false,
  async fetch(ctx): Promise<RawPayload> {
    const {body} = await fetchText(
      ctx,
      `${JMATILE_BASE}/nowc/targetTimes_N3.json`,
      {},
      15_000,
    );
    const frame = parseTargetTimes(body, ['thns']);
    const frameKey = `${frame.basetime}/${frame.validtime}`;
    const cached = tileFrameCache.get('jma-nowcast');
    if (cached && cached.frameKey === frameKey) {
      return {body: cached.body, contentType: 'application/json'};
    }
    const results = await fetchTileMaxLevels(
      ctx,
      (_element, x, y) =>
        `${JMATILE_BASE}/nowc/${frame.basetime}/none/${frame.validtime}/surf/thns/${TILE_ZOOM}/${x}/${y}.png`,
      LIGHTNING_COLOR_LEVELS,
    );
    const tiles = results
      .filter(t => t.maxLevel >= 1)
      .map(t => ({x: t.x, y: t.y, max_level: t.maxLevel}));
    const payload = JSON.stringify({
      frame: {...frame, fetchedAtIso: ctx.now.toISOString()},
      tiles,
    });
    tileFrameCache.set('jma-nowcast', {frameKey, body: payload});
    return {body: payload, contentType: 'application/json'};
  },
  parse(raw) {
    const data = obj(parseJson(raw));
    const frame = obj(data.frame);
    const validtime = str(frame.validtime);
    const out: EventInput[] = [];
    const seenTiles = new Set<string>();
    for (const rawTile of arr(data.tiles).slice(0, 1000)) {
      const valid = validTile(obj(rawTile), 1, 4);
      if (!valid) continue;
      const {x, y, level} = valid;
      const key = `${x},${y}`;
      if (seenTiles.has(key)) continue;
      seenTiles.add(key);
      const {latitude, longitude} = tileCenterLatLon(x, y);
      out.push({
        sourceId: 'jma-nowcast',
        externalId: `nowc-thns-${validtime ?? 'x'}-${x}-${y}`,
        kind: 'lightning',
        title: `雷活動度 ${LIGHTNING_LEVEL_NAMES[level] ?? ''}`.trim(),
        severity: LIGHTNING_SEVERITY[level] ?? 'info',
        latitude,
        longitude,
        occurredAt: str(frame.validtimeIso),
        expiresAt: tileExpiresAt(frame),
        metadata: {level, element: 'thns', tile: {x, y, zoom: TILE_ZOOM}},
      });
    }
    return out;
  },
});

/*
 * ------------------
 * jma-risk (キキクル危険度分布)
 * ------------------
 */

const RISK_ELEMENTS: readonly {element: string; kind: Kind; name: string}[] = [
  {element: 'land', kind: 'sediment', name: '土砂災害'},
  {element: 'inund', kind: 'flood', name: '浸水害'},
  {element: 'flood_mesh', kind: 'flood', name: '洪水害'},
];

/**
 * ------------------
 * 気象庁キキクル（危険度分布）のアダプタ。都道府県単位に集約する。
 * ------------------
 */
export const jmaRiskAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'jma-risk',
  pollIntervalSec: 300,
  requiresCredential: false,
  async fetch(ctx): Promise<RawPayload> {
    const {body} = await fetchText(
      ctx,
      `${JMATILE_BASE}/risk/targetTimes.json`,
      {},
      15_000,
    );
    const frame = parseTargetTimes(
      body,
      RISK_ELEMENTS.map(e => e.element),
    );
    const frameKey = `${frame.basetime}/${frame.member}/${frame.validtime}`;
    const cached = tileFrameCache.get('jma-risk');
    if (cached && cached.frameKey === frameKey) {
      return {body: cached.body, contentType: 'application/json'};
    }
    const results = await fetchTileMaxLevels(
      ctx,
      (element, x, y) =>
        `${JMATILE_BASE}/risk/${frame.basetime}/${frame.member}/${frame.validtime}/surf/${element}/${TILE_ZOOM}/${x}/${y}.png`,
      RISK_COLOR_LEVELS,
      RISK_ELEMENTS.map(e => e.element),
      true,
    );
    const tiles = results
      .filter(t => t.maxLevel >= 2)
      .map(t => ({element: t.element, x: t.x, y: t.y, max_level: t.maxLevel}));
    // ----------------------------------------------------------
    // 色付きピクセル位置からの都道府県別集約。取得時点で計算する
    // （parse は bundle に対して純粋なまま）。
    // ----------------------------------------------------------
    const hazardMap = new Map<
      string,
      {
        prefName: string;
        tileCount: number;
        elements: Record<string, number | null>;
      }
    >();
    for (const t of results) {
      for (const [prefName, level] of Object.entries(t.prefLevels ?? {})) {
        const agg = hazardMap.get(prefName) ?? {
          prefName,
          tileCount: 0,
          elements: {land: null, inund: null, flood_mesh: null},
        };
        agg.tileCount += 1;
        const prev = agg.elements[t.element] ?? null;
        agg.elements[t.element] = prev === null ? level : Math.max(prev, level);
        hazardMap.set(prefName, agg);
      }
    }
    const payload = JSON.stringify({
      frame: {...frame, fetchedAtIso: ctx.now.toISOString()},
      tiles,
      hazard: [...hazardMap.values()],
    });
    tileFrameCache.set('jma-risk', {frameKey, body: payload});
    return {
      body: payload,
      contentType: 'application/json',
    };
  },
  parse(raw) {
    const data = obj(parseJson(raw));
    const frame = obj(data.frame);
    const validtime = str(frame.validtime);
    const byElement = new Map(RISK_ELEMENTS.map(e => [e.element, e]));
    const byPrefecture = new Map<
      string,
      {
        maxLevel: number;
        tileCount: number;
        elements: Record<string, number | null>;
      }
    >();
    const out: EventInput[] = [];
    const seenTiles = new Set<string>();
    for (const rawTile of arr(data.tiles).slice(0, 3000)) {
      const tile = obj(rawTile);
      const valid = validTile(tile, 2, 5);
      if (!valid) continue;
      const {x, y, level} = valid;
      const element = str(tile.element) ?? '';
      const spec = byElement.get(element);
      // ------------------
      // 未知要素はイベントにしない。
      // ------------------
      if (!spec) continue;
      const key = `${element},${x},${y}`;
      if (seenTiles.has(key)) continue;
      seenTiles.add(key);
      const {latitude, longitude} = tileCenterLatLon(x, y);
      out.push({
        sourceId: 'jma-risk',
        externalId: `risk-${element}-${validtime ?? 'x'}-${x}-${y}`,
        kind: spec.kind,
        title: `キキクル ${spec.name} ${RISK_LEVEL_NAMES[level] ?? ''}`.trim(),
        severity: RISK_SEVERITY[level] ?? 'low',
        latitude,
        longitude,
        occurredAt: str(frame.validtimeIso),
        expiresAt: tileExpiresAt(frame),
        metadata: {level, element, tile: {x, y, zoom: TILE_ZOOM}},
      });
      {
        const prefName = prefectureAt(latitude, longitude);
        if (prefName) {
          const agg = byPrefecture.get(prefName) ?? {
            maxLevel: 0,
            tileCount: 0,
            elements: {land: null, inund: null, flood_mesh: null} as Record<
              string,
              number | null
            >,
          };
          agg.maxLevel = Math.max(agg.maxLevel, level);
          agg.tileCount += 1;
          const prev = agg.elements[element] ?? null;
          agg.elements[element] = prev === null ? level : Math.max(prev, level);
          byPrefecture.set(prefName, agg);
        }
      }
    }
    /*
     * ------------------
     * 都道府県単位 hazard-risk 集約
     * ------------------
     */
    // -------------------------------------------------------------
    // 上のタイル別土砂／洪水イベントと共存する。タイルは位置の
    // 粒度を保ち、hazard-risk は a2s/bots が消費する安定した
    // 都道府県別 active set である（都道府県ごとにイベント1件、
    // 同一性はフレームに依存しない）。正常に読めたフレームにない
    // 都道府県は active-set 終了判定で解決する。expiresAt
    // （タイルと同様に取得＋10分）は、失敗したポーリングで残留
    // させないためのバックストップである。都道府県の割り当ては
    // 簡略化した境界に対する色付きピクセル位置による（約1 km
    // サンプリング。tilePrefectureLevels 参照）。source-coverage.md
    // に記載。bundle の hazard（取得時のピクセル位置集約）が優先し、
    // 上のタイル中心集約はピクセル集約が存在する前に記録された
    // bundle 向けフォールバックに過ぎない。
    // -------------------------------------------------------------
    if (Array.isArray(data.hazard)) {
      byPrefecture.clear();
      for (const rawAgg of arr(data.hazard).slice(0, 47)) {
        const agg = obj(rawAgg);
        const prefName = str(agg.prefName);
        // ------------------
        // 未知都道府県を hazard-risk-00 に衝突させない。
        // ------------------
        if (!prefName || !PREFECTURE_NAMES.includes(prefName)) continue;
        const elements: Record<string, number | null> = {
          land: null,
          inund: null,
          flood_mesh: null,
        };
        let maxLevel = 0;
        for (const e of RISK_ELEMENTS) {
          const rawLevel = num(obj(agg.elements)[e.element]);
          const level =
            rawLevel !== null && Number.isInteger(rawLevel)
              ? numInRange(rawLevel, 2, 5)
              : null;
          elements[e.element] = level;
          if (level !== null) maxLevel = Math.max(maxLevel, level);
        }
        if (maxLevel < 2) continue;
        const tileCountRaw = num(agg.tileCount);
        byPrefecture.set(prefName, {
          maxLevel,
          tileCount:
            tileCountRaw !== null &&
            Number.isInteger(tileCountRaw) &&
            tileCountRaw >= 0
              ? Math.min(tileCountRaw, 10000)
              : 0,
          elements,
        });
      }
    }
    const prefOrder = japanPrefectures();
    for (const [prefName, agg] of byPrefecture) {
      const idx = prefOrder.findIndex(p => p.name === prefName);
      const prefCode = String(idx + 1).padStart(2, '0');
      const label = prefOrder[idx]?.label;
      const breakdown = RISK_ELEMENTS.filter(
        e => agg.elements[e.element] !== null,
      )
        .map(
          e => `${e.name}${RISK_LEVEL_NAMES[agg.elements[e.element]!] ?? ''}`,
        )
        .join('、');
      out.push({
        sourceId: 'jma-risk',
        externalId: `hazard-risk-${prefCode}`,
        kind: 'hazard-risk',
        title:
          `危険度分布 ${prefName} ${RISK_LEVEL_NAMES[agg.maxLevel] ?? ''}`.trim(),
        body:
          `${prefName}ではキキクル（危険度分布）が` +
          `${RISK_LEVEL_NAMES[agg.maxLevel] ?? ''}レベルに達しています` +
          `${breakdown ? `（${breakdown}）` : ''}。` +
          '自治体の避難情報と気象庁の発表を確認してください。',
        region: prefName,
        severity: RISK_SEVERITY[agg.maxLevel] ?? 'low',
        latitude: label?.[1] ?? null,
        longitude: label?.[0] ?? null,
        occurredAt: str(frame.validtimeIso),
        expiresAt: tileExpiresAt(frame),
        metadata: {
          prefCode,
          prefName,
          maxLevel: agg.maxLevel,
          maxLevelName: RISK_LEVEL_NAMES[agg.maxLevel] ?? null,
          elements: agg.elements,
          tileCount: agg.tileCount,
          baseTime: str(frame.basetime),
          validTime: validtime,
          released: false,
        },
      });
    }
    return out;
  },
  parseActiveSet(raw) {
    // ------------------------------------------------------------
    // 正常に取得したフレームは全国集合である。タイル失敗は fetch()
    // を中止するため、ここで都道府県が不在なのはレベル2未満への
    // 本物の低下である。この方法で閉じるのは hazard-risk のみ。
    // 土砂／洪水タイルは従来どおり expiresAt で期限切れになる。
    // ------------------------------------------------------------
    const data = obj(parseJson(raw));
    const frame = obj(data.frame);
    const frameOk =
      typeof frame.basetime === 'string' &&
      typeof frame.validtime === 'string' &&
      frame.basetime === frame.validtime &&
      Array.isArray(data.tiles);
    return {
      events: jmaRiskAdapter.parse(raw),
      // -------------------------------------------------------------
      // フレーム形が崩れたバンドルを「全国で危険なし」と読んで
      // hazard-risk を全て閉じない。正常な空フレームだけ complete。
      // -------------------------------------------------------------
      coverage: frameOk ? {scopes: null, complete: true} : null,
    };
  },
});
