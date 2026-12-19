import {
  localizePlaceName,
  recordUntranslatedTerms,
} from '@atlas-earth-signal/earth-signal-core';
import type {EventInput} from '@atlas-earth-signal/earth-signal-core';
import {fetchText, num, str, parseJson, SourceFormatError} from './adapter.ts';
import type {SourceAdapter} from './adapter.ts';
import {
  capText,
  decodeHtmlEntities,
  isoOrNull,
  jstIsoOrNull,
  latitudeOrNull,
  longitudeOrNull,
  magnitudeOrNull,
  obj,
} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 追加経路。NOWPHAS 波浪観測と香港天文台の
 * 有感地震報告。両者の利用条件確認は docs/data-sources.md にある。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * NOWPHAS 波浪観測
 * ------------------
 */

// ---------------------------------------------------------------
// リアルタイムサイト自体の地図データ。観測局マスタ XML と全国
// 現在値 XML 1件（2026-12-12 に実確認: マスタに120局、mapdata
// 124行、有義波高あり56件）。観測局ごとの取得はしない。
// ---------------------------------------------------------------
const NOWPHAS_SETUP_URL = 'https://nowphas.mlit.go.jp/PROG/xml/POINT_SETUP.xml';
const NOWPHAS_MAP_URL = 'https://nowphas.mlit.go.jp/mapxml/';

const COMPASS_JA: Record<string, string> = {
  N: '北',
  NNE: '北北東',
  NE: '北東',
  ENE: '東北東',
  E: '東',
  ESE: '東南東',
  SE: '南東',
  SSE: '南南東',
  S: '南',
  SSW: '南南西',
  SW: '南西',
  WSW: '西南西',
  W: '西',
  WNW: '西北西',
  NW: '北西',
  NNW: '北北西',
};

/**
 * ------------------
 * "202612121900"（JST）-> ISO 8601、または null。
 * ------------------
 */
function nowphasTimeIso(raw: string | null): string | null {
  const m = raw?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  return m ? jstIsoOrNull(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!) : null;
}

/**
 * ------------------------------------------------------
 * 有義波の値。通常の数値、圧力から導出した推定値は "(1.23)"、
 * 欠測は "" / "99999"。
 * ------------------------------------------------------
 */
function nowphasValue(
  raw: string,
  max: number,
): {value: number; estimated: boolean} | null {
  const text = raw.trim();
  if (!text || text === '99999') return null;
  const estimated = text.startsWith('(') && text.endsWith(')');
  const value = num(estimated ? text.slice(1, -1) : text);
  return value === null || value < 0 || value > max ? null : {value, estimated};
}

interface NowphasStation {
  code: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
  except2hr: boolean;
}

function parseNowphasSetup(xml: string): Map<string, NowphasStation> {
  const stations = new Map<string, NowphasStation>();
  for (const m of [...xml.matchAll(/<point\s+([^>]*)>/g)].slice(0, 500)) {
    const attrs = m[1]!;
    const attr = (name: string): string | null =>
      attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1] ?? null;
    const code = attr('code');
    const name = attr('name');
    if (!code || !/^\d{1,6}$/.test(code) || !name || stations.has(code))
      continue;
    stations.set(code, {
      code,
      name: capText(decodeHtmlEntities(name), 100),
      latitude: latitudeOrNull(num(attr('lat'))),
      longitude: longitudeOrNull(num(attr('lon'))),
      except2hr: attr('except2hr') === '1',
    });
  }
  return stations;
}

/**
 * -----------------------------------------------------------------
 * NOWPHAS（全国港湾海洋波浪情報網）の有義波観測。
 * 潮位と同様のスナップショット意味論。現在値のある観測局ごとに
 * 波浪イベント1件、安定した同一性、陳腐化バックストップとしての
 * expiresAt（観測局が欠けるのは欠測であり全て問題なしではない
 * ため、意図的に active-set ソースにはしない）。値は未審査の
 * リアルタイム推定値で異常値を含み得る。本文にその旨を記す。
 * 再配布は出典表示必須（政府標準利用規約／CC BY 互換）だが、
 * サイトは定期的な自動収集を控えるよう求めているため、この経路は
 * opt-in で既定は内部向け（docs/data-sources.md）。
 * -----------------------------------------------------------------
 */
export const nowphasAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'nowphas',
  pollIntervalSec: 1200,
  requiresCredential: false,
  async fetch(ctx) {
    // -----------------------------------------------------------
    // 地図ページはキャッシュ回避用サフィックスを付ける。固定の
    // サフィックスにより要求を識別可能かつキャッシュに優しく保つ。
    // マスタと現在値は独立なので並行取得する。
    // -----------------------------------------------------------
    const [setup, map] = await Promise.all([
      fetchText(ctx, NOWPHAS_SETUP_URL, {}, 20_000),
      fetchText(ctx, `${NOWPHAS_MAP_URL}atlas`, {}, 20_000),
    ]);
    return {
      body: JSON.stringify({setupXml: setup.body, mapXml: map.body}),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    const data = obj(parseJson(raw));
    const setupXml = str(data.setupXml);
    const mapXml = str(data.mapXml);
    if (!setupXml || !mapXml) {
      throw new SourceFormatError(
        'NOWPHAS の取得バンドル形式を認識できませんでした',
      );
    }
    const stations = parseNowphasSetup(setupXml);
    const head = mapXml.match(/<DataMap\s+([^>]*)>/);
    if (stations.size < 50 || !head) {
      throw new SourceFormatError(
        'NOWPHAS の観測点マスタまたは現在値の形式を認識できませんでした',
      );
    }
    const attr = (name: string): string | null =>
      head[1]!.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1] ?? null;
    const time20min = nowphasTimeIso(attr('time20min'));
    const time2hr = nowphasTimeIso(attr('time2hr'));
    const timeGps = nowphasTimeIso(attr('time20minGPS'));
    if (!time20min) {
      throw new SourceFormatError('NOWPHAS の観測時刻を読めませんでした');
    }
    const rows = [
      ...mapXml.matchAll(/<mapdata code="(\d+)">([\s\S]*?)<\/mapdata>/g),
    ];
    if (rows.length < 50) {
      throw new SourceFormatError(
        `NOWPHAS の現在値の行数が想定と違います (${rows.length})`,
      );
    }
    const tag = (block: string, name: string): string =>
      block.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] ?? '';
    const out: EventInput[] = [];
    const seenCodes = new Set<string>();
    for (const m of rows.slice(0, 1000)) {
      const code = m[1]!;
      if (seenCodes.has(code)) continue;
      seenCodes.add(code);
      const station = stations.get(code);
      if (!station) continue;
      const height = nowphasValue(tag(m[2]!, 'yugiha'), 50);
      // ------------------
      // 欠測のためイベントなし
      // ------------------
      if (!height) continue;
      const period = nowphasValue(tag(m[2]!, 'shiyuki'), 60);
      const rawDirection = tag(m[2]!, 'namimuki').trim();
      const direction = rawDirection in COMPASS_JA ? rawDirection : null;
      const directionJa = direction ? (COMPASS_JA[direction] ?? null) : null;
      // -----------------------------------------------------------
      // GPS ブイはコード800-899、偶数時観測局はマスタでフラグが
      // 立っている。各区分に固有のフレーム時刻がある。
      // -----------------------------------------------------------
      const codeNum = Number(code);
      const observedAt =
        codeNum >= 800 && codeNum < 900
          ? (timeGps ?? time20min)
          : station.except2hr
            ? (time2hr ?? time20min)
            : time20min;
      const ttlMin = station.except2hr ? 150 : 60;
      const expiresAt = new Date(
        Date.parse(observedAt) + ttlMin * 60_000,
      ).toISOString();
      out.push({
        sourceId: 'nowphas',
        externalId: `nowphas-${code}`,
        kind: 'wave',
        title: `波浪観測 ${station.name} 有義波高${height.value}m`,
        body:
          `${station.name}の有義波高は${height.value}m` +
          `${period ? `、有義波周期は${period.value}秒` : ''}` +
          `${directionJa ? `、波向は${directionJa}` : ''}です。` +
          `${height.estimated ? '（水圧変動からの推定値）' : ''}` +
          'リアルタイムの速報値で、異常値を含む場合があります。',
        region: station.name,
        severity: 'info',
        latitude: station.latitude,
        longitude: station.longitude,
        occurredAt: observedAt,
        expiresAt,
        metadata: {
          stationCode: code,
          stationName: station.name,
          waveHeightM: height.value,
          wavePeriodS: period?.value ?? null,
          waveDirection: direction,
          waveDirectionJa: directionJa,
          estimated: height.estimated,
          observedAt,
          sourceUrl: 'https://nowphas.mlit.go.jp/',
        },
      });
    }
    return out;
  },
});

/*
 * ------------------
 * 香港天文台 有感地震（HKO）
 * ------------------
 */

const HKO_URL =
  'https://data.weather.gov.hk/weatherAPI/opendata/earthquake.php' +
  '?dataType=feltearthquake&lang=en';

/**
 * -----------------------------------------------------------------
 * 香港天文台の有感地震報告。公式オープンデータ API 経由
 * （DATA.GOV.HK 条件: 出典表示付きで再配布可）。API は最新の
 * 報告1件を返し、なければ {} を返す（2026-12-12 に実確認）。
 * 不在は復旧の信号ではないため active-set 終了判定はしない。
 * 地域名は地名辞書を通す。英語の詳細文は metadata（原文）に
 * 残し、本文には決して入れない。
 * -----------------------------------------------------------------
 */
export const hkoAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'hko',
  pollIntervalSec: 600,
  requiresCredential: false,
  fetch: ctx => fetchText(ctx, HKO_URL),
  parse(raw) {
    const parsed = parseJson(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SourceFormatError('HKO の応答形式を認識できませんでした');
    }
    const data = obj(parsed);
    // ------------------
    // 有感報告なし
    // ------------------
    if (Object.keys(data).length === 0) return [];
    const ptime = isoOrNull(str(data.ptime));
    const magnitude = magnitudeOrNull(num(data.mag));
    const regionRaw = str(data.region) ? capText(str(data.region)!, 200) : null;
    if (!ptime || magnitude === null || !regionRaw) {
      throw new SourceFormatError(
        'HKO 有感地震報告の必須項目を読めませんでした',
      );
    }
    const regionLoc = localizePlaceName(regionRaw);
    recordUntranslatedTerms(regionLoc.untranslated);
    const region = regionLoc.text;
    const intensityRaw =
      str(data.intensity) ??
      (num(data.intensity) !== null ? String(num(data.intensity)) : null);
    const intensity = intensityRaw ? capText(intensityRaw, 20) : null;
    return [
      {
        sourceId: 'hko',
        externalId: `hko-${ptime}`,
        kind: 'quake',
        title: `香港有感地震 ${region} M${magnitude}`,
        body:
          `${region}を震源とするマグニチュード${magnitude}の地震が` +
          '香港で感じられました。' +
          `${intensity ? `香港での震度は${intensity}と報告されています。` : ''}` +
          '香港天文台の発表を確認してください。',
        region,
        magnitude,
        latitude: latitudeOrNull(num(data.lat)),
        longitude: longitudeOrNull(num(data.lon)),
        occurredAt: ptime,
        metadata: {
          intensity,
          updateTime: isoOrNull(str(data.updateTime)),
          original: {
            region: regionRaw,
            details: str(data.details)
              ? capText(str(data.details)!, 2000)
              : null,
          },
          untranslatedTerms: regionLoc.untranslated,
          sourceUrl: 'https://www.hko.gov.hk/en/',
        },
      },
    ];
  },
});

/**
 * ------------------
 * 追加観測アダプタ（NOWPHAS・HKO）の一覧。
 * ------------------
 */
export const EXTRA_ADAPTERS: readonly SourceAdapter[] = Object.freeze([
  nowphasAdapter,
  hkoAdapter,
]);
