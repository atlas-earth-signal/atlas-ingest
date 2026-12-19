import type {EventInput, Severity} from '@atlas-earth-signal/earth-signal-core';
import {
  fetchText,
  num,
  str,
  parseJson,
  SourceFormatError,
  SourceHttpError,
} from './adapter.ts';
import type {FetchContext, SourceAdapter} from './adapter.ts';
import {
  arr,
  capText,
  isoOrNull,
  jstIsoOrNull,
  latitudeOrNull,
  longitudeOrNull,
  mapLimit,
  numInRange,
  obj,
} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 環境・観測アダプタ（WBGT 熱中症警戒、JMA 潮位、そらまめくん
 * 大気質）。取得できない範囲は「全て問題なし」と読まない。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * 環境省 熱中症警戒アラート (WBGT)
 * ------------------
 */
const WBGT_ALERT_BASE = 'https://www.wbgt.env.go.jp/alert/dl';
const WBGT_PUBLISH_HOURS = ['17', '14', '10', '05'] as const;
const WBGT_LEVEL_NAMES: Record<number, string> = {
  1: '熱中症警戒アラート',
  2: '熱中症特別警戒アラートの判定',
  3: '熱中症特別警戒アラート',
  9: '発表時間外',
};

/**
 * ------------------
 * 候補 CSV URL。新しい順（当日 -> 前日、JST 基準）。
 * ------------------
 */
function wbgtCandidateUrls(now: Date): string[] {
  const jst = new Date(now.getTime() + 9 * 3600_000);
  const urls: string[] = [];
  for (const dayOffset of [0, -1]) {
    const d = new Date(jst.getTime() + dayOffset * 86400_000);
    const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    for (const hour of WBGT_PUBLISH_HOURS) {
      // ------------------
      // 当日の未来の発行時刻はまだ存在しないため取得しない。
      // ------------------
      if (dayOffset === 0 && Number(hour) > jst.getUTCHours()) continue;
      urls.push(
        `${WBGT_ALERT_BASE}/${d.getUTCFullYear()}/alert_${ymd}_${hour}.csv`,
      );
    }
  }
  return urls;
}

function validateWbgtCsv(text: string): void {
  if (
    !text
      .trim()
      .replace(/^\ufeff/, '')
      .trim()
  ) {
    throw new SourceFormatError(
      '環境省 WBGT の CSV が空です（形式変更の疑いがあります）',
    );
  }
  const lines = text.replace(/^\ufeff/, '').split(/\r?\n/);
  if (!lines.slice(0, 20).some(l => l.startsWith('ReportDate,'))) {
    throw new SourceFormatError(
      '環境省 WBGT の CSV に ReportDate メタ行がありません（形式変更の疑いがあります）',
    );
  }
  if (!lines.some(l => l.startsWith('府県予報区,'))) {
    throw new SourceFormatError(
      '環境省 WBGT の CSV に府県予報区の表見出しがありません（形式変更の疑いがあります）',
    );
  }
}

/**
 * ------------------
 * 環境省 熱中症警戒アラート（WBGT）のアダプタ。季節外は0件が正常。
 * ------------------
 */
export const wbgtAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'wbgt',
  pollIntervalSec: 600,
  requiresCredential: false,
  async fetch(ctx: FetchContext) {
    // ----------------------------------------------------------------
    // 季節運用（4月下旬〜10月下旬）。オフシーズンにはファイルが
    // 単に存在しない。それは「全て問題なし」ではなく「データなし」
    // （成功、0件）である。取得できたが不正な形式のファイルは形式エラー。
    // ----------------------------------------------------------------
    let parseError: SourceFormatError | null = null;
    let fetchError: unknown = null;
    for (const url of wbgtCandidateUrls(ctx.now)) {
      let text: string;
      try {
        text = (await fetchText(ctx, url, {}, 15_000)).body;
      } catch (err) {
        // -----------------------------------------------------------
        // 404 だけが「その発行にファイルがない」を意味する。500・
        // 429・通信障害をオフシーズン（データなし）と読まない。
        // -----------------------------------------------------------
        if (!(err instanceof SourceHttpError && err.status === 404)) {
          fetchError ??= err;
        }
        continue;
      }
      try {
        validateWbgtCsv(text);
      } catch (err) {
        parseError = err as SourceFormatError;
        continue;
      }
      return {body: text, contentType: 'text/csv'};
    }
    if (parseError) throw parseError;
    if (fetchError) throw fetchError;
    // ------------------
    // オフシーズン。データなし
    // ------------------
    return {body: '', contentType: 'text/csv'};
  },
  parse(raw) {
    // ------------------
    // データなし（オフシーズン）
    // ------------------
    if (!raw.trim()) return [];
    validateWbgtCsv(raw);
    const lines = raw.replace(/^\ufeff/, '').split(/\r?\n/);
    const meta: Record<string, string> = {};
    for (const line of lines) {
      const idx = line.indexOf(',');
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim();
      if (!key || key === '府県予報区') break;
      meta[key] = line
        .slice(idx + 1)
        .replace(/,+$/, '')
        .trim();
    }
    const dm = (meta.ReportDate ?? '').match(/^(\d{4})[/-](\d{2})[/-](\d{2})$/);
    const tm = (meta.ReportTime ?? '').match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
    const reportDtRaw =
      dm && tm
        ? jstIsoOrNull(
            +dm[1]!,
            +dm[2]!,
            +dm[3]!,
            +tm[1]!,
            +tm[2]!,
            +(tm[3] ?? 0),
          )
        : null;
    // ------------------
    // 秒なし表記の従来形式を保つ。
    // ------------------
    const reportDt =
      reportDtRaw && tm && tm[3] === undefined
        ? reportDtRaw.replace(':00+09:00', '+09:00')
        : reportDtRaw;
    const headerIdx = lines.findIndex(l => l.startsWith('府県予報区,'));
    const out: EventInput[] = [];
    const seenAreas = new Set<string>();
    for (const line of lines.slice(headerIdx + 1, headerIdx + 501)) {
      if (!line.trim()) continue;
      const cells = line.split(',');
      // ---------------------------------------------------------------
      // 列。0=地域名 / 3=地域コード / 4=都道府県 /
      // 6,7=対象日フラグ / 8以降=観測局別 WBGT（"name:value" 部分）
      // ---------------------------------------------------------------
      const areaName = capText((cells[0] ?? '').trim(), 100);
      const areaCode = (cells[3] ?? '').trim();
      if (!areaName || !/^[A-Za-z0-9_-]{1,32}$/.test(areaCode)) continue;
      if (seenAreas.has(areaCode)) continue;
      seenAreas.add(areaCode);
      const flag = (i: number): number => {
        const v = (cells[i] ?? '').trim();
        const n = v === '' ? 0 : Number.parseInt(v, 10);
        return Number.isNaN(n) ? 0 : n;
      };
      const level = Math.max(flag(6), flag(7));
      if (level !== 1 && level !== 2 && level !== 3) continue;
      let maxWbgt: number | null = null;
      for (const cell of cells.slice(8, 200)) {
        for (const part of cell.split('/')) {
          const j = part.lastIndexOf(':');
          if (j >= 0) {
            const v = numInRange(num(part.slice(j + 1)), -10, 60);
            if (v !== null && (maxWbgt === null || v > maxWbgt)) maxWbgt = v;
          }
        }
      }
      // ------------------
      // 保守的に保つ（決して high にしない）。
      // ------------------
      const severity: Severity = level >= 2 ? 'medium' : 'low';
      out.push({
        sourceId: 'wbgt',
        // -------------------------------------------------------
        // 発行をまたいで地域ごとに安定。次の検証済み発行にない地域は
        // 警戒が解除されたものとする（active set）。
        // -------------------------------------------------------
        externalId: `wbgt-${areaCode}`,
        kind: 'heat',
        title: `${WBGT_LEVEL_NAMES[level] ?? '熱中症警戒アラート'} ${areaName}`,
        body: `暑さ指数（WBGT）は最大${maxWbgt ?? '不明'}の見込みです。こまめな水分補給と休憩を心がけてください。`,
        region: capText((cells[4] ?? '').trim(), 100) || areaName,
        severity,
        occurredAt: reportDt,
        metadata: {
          level,
          maxWbgt,
          areaCode,
          targetDate1: meta.TargetDate1 ?? null,
          targetDate2: meta.TargetDate2 ?? null,
        },
      });
    }
    return out;
  },
  parseActiveSet(raw) {
    // -----------------------------------------------------------
    // 空の body ＝オフシーズンのデータなしであり、明示的に全て
    // 問題なしではない。coverage がないため何も閉じない。検証済み
    // CSV は現在の警戒集合の全体である（警戒ゼロを含む）。
    // -----------------------------------------------------------
    if (!raw.trim()) return {events: [], coverage: null};
    return {
      events: wbgtAdapter.parse(raw),
      coverage: {scopes: null, complete: true},
    };
  },
});

/*
 * ------------------
 * 気象庁 潮位観測情報 (tide)
 * ------------------
 */
const TIDE_BASE = 'https://www.jma.go.jp/bosai/tidelevel';

/**
 * ------------------
 * 気象庁 潮位観測のアダプタ。観測点単位の部分失敗を残す。
 * ------------------
 */
export const tideAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'tide',
  pollIntervalSec: 600,
  requiresCredential: false,
  async fetch(ctx: FetchContext) {
    // ----------------------------------------------------------------
    // 前提データ（データ時刻＋観測局マスタ）の失敗はポーリング全体を
    // 失敗させる。単一観測局の失敗はその観測局だけを除外する。
    // 観測値は JST 日付をキーとする観測局別ファイルである。
    // kind は "tide"（観測値）。"tide-info" は XML フィード側である。
    // ----------------------------------------------------------------
    // ------------------
    // 前提データの失敗は分類（429・401等）を保ったまま伝播させる。
    // ------------------
    const [timeRaw, areaRaw] = await Promise.all([
      fetchText(ctx, `${TIDE_BASE}/data/tide/tide_time.json`, {}, 15_000),
      fetchText(ctx, `${TIDE_BASE}/const/tide_area.json`, {}, 20_000),
    ]);
    const timeData = obj(parseJson(timeRaw.body));
    const areaData = obj(parseJson(areaRaw.body));
    const dataTime = str(timeData.time);
    if (!dataTime) {
      throw new SourceFormatError(
        '潮位のデータ時刻（tide_time.json） に time がありません',
      );
    }
    interface Station {
      code: string | number;
      name: unknown;
      lat: unknown;
      lon: unknown;
      level4: unknown;
      level5: unknown;
      operatorType: unknown;
      operatorName: unknown;
      address: unknown;
      cityCode: string;
      cityName: unknown;
      warningAreaCode: unknown;
    }
    const stations: Station[] = [];
    // ---------------------------------------------------------------
    // tide_area.json は観測点ごとに運営主体（type/typeName）と住所
    // （addr）を持ち、外側のキーが所在市町村（class20）、class30
    // コードが高潮警報区域である（2026-12-12 実取得で確認）。
    // 互換APIの「運営」欄はここから埋める。捏造はしない。
    // ---------------------------------------------------------------
    const seenStationCodes = new Set<string>();
    for (const [cityCode, rawArea] of Object.entries(areaData).slice(0, 5000)) {
      const area = obj(rawArea);
      for (const rawClass30 of arr(area.class30s)) {
        const class30 = obj(rawClass30);
        const standard = obj(class30.standard);
        for (const rawSt of arr(class30.stations)) {
          const st = obj(rawSt);
          const codeText =
            typeof st.code === 'number'
              ? String(st.code)
              : typeof st.code === 'string'
                ? st.code.trim()
                : '';
          if (
            /^[A-Za-z0-9_-]{1,32}$/.test(codeText) &&
            !seenStationCodes.has(codeText) &&
            stations.length < 2000
          ) {
            seenStationCodes.add(codeText);
            stations.push({
              code: typeof st.code === 'number' ? st.code : codeText,
              name: st.name ?? null,
              lat: st.lat ?? null,
              lon: st.lon ?? null,
              level4: standard.level4 ?? null,
              level5: standard.level5 ?? null,
              operatorType: st.type ?? null,
              operatorName: st.typeName ?? null,
              address:
                typeof st.addr === 'string'
                  ? st.addr.replace(/[\s　]+/g, ' ').trim()
                  : null,
              cityCode,
              cityName: area.name ?? null,
              warningAreaCode: class30.code ?? null,
            });
          }
        }
      }
    }
    if (!stations.length)
      throw new SourceFormatError('潮位の観測点マスタが空です');
    const dt = new Date(dataTime);
    if (Number.isNaN(dt.getTime())) {
      throw new SourceFormatError(
        `潮位のデータ時刻を読めませんでした: ${dataTime}`,
      );
    }
    const jst = new Date(dt.getTime() + 9 * 3600_000);
    const dateKey = `${jst.getUTCFullYear()}${String(jst.getUTCMonth() + 1).padStart(2, '0')}${String(jst.getUTCDate()).padStart(2, '0')}`;

    const results = (
      await mapLimit(stations, 8, async st => {
        try {
          const {body} = await fetchText(
            ctx,
            `${TIDE_BASE}/data/tide/tide_obs_${dateKey}_${st.code}.json`,
            {},
            15_000,
          );
          return {...st, obs: obj(parseJson(body))};
        } catch {
          // ------------------
          // 観測局単位の失敗。その観測局だけを除外
          // ------------------
          return null;
        }
      })
    ).filter(r => r !== null);
    if (!results.length) {
      throw new SourceFormatError(
        '潮位の観測値を1観測点も取得できませんでした',
      );
    }
    const failedStations = stations.length - results.length;
    return {
      body: JSON.stringify({
        data_time: dataTime,
        date_key: dateKey,
        stations: results,
        ...(failedStations > 0
          ? {
              partialErrors: [
                `潮位観測点 ${failedStations}/${stations.length} 件を取得できませんでした`,
              ],
            }
          : {}),
      }),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    const data = obj(parseJson(raw));
    const out: EventInput[] = [];
    let brokenStations = 0;
    for (const rawSt of arr(data.stations).slice(0, 2000)) {
      const st = obj(rawSt);
      const obs = obj(st.obs);
      // ---------------------------------------------------------------
      // 1観測点の形式異常で全体を落とさない。ただし全点が壊れて
      // いれば形式変更として失敗させる（0件成功と読まない）。
      // ---------------------------------------------------------------
      if (String(obs.station_code ?? '') !== String(st.code ?? '')) {
        brokenStations++;
        continue;
      }
      const tide = obs.tide;
      const departure = obs.departure;
      const interval = num(obs.interval);
      if (
        !Array.isArray(tide) ||
        !Array.isArray(departure) ||
        interval === null ||
        interval <= 0 ||
        interval > 86400 ||
        tide.length > 10000 ||
        departure.length > 10000
      ) {
        brokenStations++;
        continue;
      }
      // ------------------
      // 観測局休止。観測値なしで、失敗ではない
      // ------------------
      if (!tide.length) continue;
      let latestIdx = -1;
      let maxLevel: number | null = null;
      let maxDeparture: number | null = null;
      for (let i = 0; i < Math.min(tide.length, departure.length); i++) {
        const t = numInRange(num(tide[i]), -2000, 2000);
        const d = numInRange(num(departure[i]), -2000, 2000);
        if (t !== null && (maxLevel === null || t > maxLevel)) maxLevel = t;
        if (d !== null && (maxDeparture === null || d > maxDeparture)) {
          maxDeparture = d;
        }
        if (t !== null && d !== null) latestIdx = i;
      }
      if (latestIdx < 0) {
        brokenStations++;
        continue;
      }
      const level = numInRange(num(tide[latestIdx]), -2000, 2000);
      const dep = numInRange(num(departure[latestIdx]), -2000, 2000);
      const dayStart = new Date(String(obs.time ?? ''));
      if (Number.isNaN(dayStart.getTime())) {
        brokenStations++;
        continue;
      }
      const observed = new Date(
        dayStart.getTime() + interval * latestIdx * 1000,
      );
      const name = str(st.name) ? capText(str(st.name)!, 100) : null;
      const dateKey =
        typeof data.date_key === 'string' && /^\d{8}$/.test(data.date_key)
          ? data.date_key
          : 'unknown';
      out.push({
        sourceId: 'tide',
        externalId: `tide-${String(st.code)}-${dateKey}`,
        kind: 'tide',
        title: `潮位観測 ${name ?? ''} ${level}cm`.replace(/\s+/g, ' ').trim(),
        body: `潮位は${level}cm（平常との差 ${dep}cm）、本日の最高潮位は${maxLevel}cmです。`,
        region: name,
        severity: 'info',
        latitude: latitudeOrNull(num(st.lat)),
        longitude: longitudeOrNull(num(st.lon)),
        occurredAt: observed.toISOString(),
        metadata: {
          stationCode: st.code ?? null,
          stationName: name,
          levelCm: level,
          departureCm: dep,
          maxLevelCm: maxLevel,
          maxDepartureCm: maxDeparture,
          standardLevel4: numInRange(num(st.level4), -2000, 2000),
          standardLevel5: numInRange(num(st.level5), -2000, 2000),
          operatorType: str(st.operatorType),
          operatorName: str(st.operatorName),
          address: str(st.address),
          cityCode: str(st.cityCode),
          cityName: str(st.cityName),
          warningAreaCode:
            str(st.warningAreaCode) ??
            (typeof st.warningAreaCode === 'number'
              ? String(st.warningAreaCode)
              : null),
        },
      });
    }
    if (!out.length && brokenStations > 0) {
      throw new SourceFormatError('潮位の観測値を1観測点も読めませんでした');
    }
    return out;
  },
});

/*
 * ------------------
 * 環境省 そらまめくん（大気質）
 * ------------------
 */
/**
 * ------------------
 * 最小 CSV リーダ（引用フィールド、CRLF）。
 * ------------------
 */
function parseCsvRows(raw: string): Record<string, string>[] {
  const lines = raw
    .replace(/^\ufeff/, '')
    .split(/\r?\n/)
    .filter(l => l.trim() !== '')
    .slice(0, 20001);
  if (!lines.length) return [];
  const splitLine = (line: string): string[] => {
    const cells: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    return cells;
  };
  const header = splitLine(lines[0]!)
    .slice(0, 100)
    .map(h => h.trim());
  return lines.slice(1).map(line => {
    const cells = splitLine(line).slice(0, 100);
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      if (!(h in row)) row[h] = capText((cells[i] ?? '').trim(), 200);
    });
    return row;
  });
}

const SORAMAME_BASE = 'https://soramame.env.go.jp/data/sokutei/noudoAll';
// ------------------------------------------------------------------
// PM2.5 1時間値の閾値（µg/m³）。35＝日平均の環境基準で、ここでは
// 時間超過マーカーとしてのみ使う。85＝都道府県の注意喚起に使う暫定
// 1時間判定値。イベントは超過マーカーであり、公式の注意喚起発表ではない。
// ------------------------------------------------------------------
const SORAMAME_PM25_THRESHOLD = 35;

/**
 * ------------------------------------------------------------------
 * 候補の時間別 CSV パス。新しい順。ファイル名は JST 日付＋時刻
 * 01-24（24＝その日の終わりの真夜中）。現在の時刻のファイルはまだ
 * 存在せず、ないファイルは HTTP 200 で SPA HTML を返すため、候補は
 * ヘッダで検証する。
 * ------------------------------------------------------------------
 */
function soramameCandidatePaths(
  now: Date,
): {path: string; observedAt: string}[] {
  const out: {path: string; observedAt: string}[] = [];
  const hourFloor = Math.floor(now.getTime() / 3600_000) * 3600_000;
  for (let back = 1; back <= 6; back++) {
    const t = new Date(hourFloor - (back - 1) * 3600_000);
    const jst = new Date(t.getTime() + 9 * 3600_000);
    const p = (n: number) => String(n).padStart(2, '0');
    let y = jst.getUTCFullYear(),
      mo = jst.getUTCMonth() + 1,
      d = jst.getUTCDate();
    let hh = jst.getUTCHours();
    if (hh === 0) {
      // ------------------
      // 00:00 JST は前日の 24.csv
      // ------------------
      const prev = new Date(jst.getTime() - 86400_000);
      y = prev.getUTCFullYear();
      mo = prev.getUTCMonth() + 1;
      d = prev.getUTCDate();
      hh = 24;
    }
    out.push({
      path: `${y}/${p(mo)}/${p(d)}/${p(hh)}.csv`,
      observedAt: t.toISOString(),
    });
  }
  return out;
}

function isSoramameCsv(text: string): boolean {
  const header = text.replace(/^\ufeff/, '').split(/\r?\n/)[0] ?? '';
  return header.startsWith('測定局コード,') && header.includes(',PM2.5,');
}

/**
 * ------------------------------------------------------------------
 * そらまめくんの大気質（PM2.5）。文書化された API
 * （soramame/api/data_search）は都道府県別月次で、東京の半月分で
 * 約1.7 MB、実測約27秒かかったため、全国を毎時ポーリングできない。
 * 代わりにサイト自体の全国時間別 CSV（noudoAll、約260 KB、
 * 約1,600局、2026-12-12 に実確認）を読む。他アダプタが使う
 * サイト内部ファイルと同種である。データ権利。ダウンロードページは
 * 著作権を省／都道府県／NIES に留保し、国以外の観測局については
 * 各都道府県へ相談するよう求めるため、このソースは opt-in のままに
 * すべきである。イベントになるのは PM2.5 閾値以上の観測局のみ。
 * それを超えるものがない検証済み CSV は正当なゼロである。
 * ------------------------------------------------------------------
 */
export const soramameAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'soramame',
  pollIntervalSec: 3600,
  requiresCredential: false,
  async fetch(ctx: FetchContext) {
    let fetchError: unknown = null;
    for (const cand of soramameCandidatePaths(ctx.now)) {
      let body: string;
      try {
        body = (
          await fetchText(ctx, `${SORAMAME_BASE}/${cand.path}`, {}, 30_000)
        ).body;
      } catch (err) {
        // ------------------
        // 404 以外（通信障害・429等）は形式エラーと区別して残す。
        // ------------------
        if (!(err instanceof SourceHttpError && err.status === 404)) {
          fetchError ??= err;
        }
        continue;
      }
      if (isSoramameCsv(body)) {
        return {
          body: JSON.stringify({observed_at: cand.observedAt, csv: body}),
          contentType: 'application/json',
        };
      }
      // ------------------
      // 欠けた時刻。SPA HTML フォールバック（HTTP 200）。1時間前を試す。
      // ------------------
    }
    if (fetchError) throw fetchError;
    throw new SourceFormatError(
      'そらまめくんの直近6時間分の全国CSVをいずれも取得できませんでした',
    );
  },
  parse(raw) {
    const data = obj(parseJson(raw));
    const csv = typeof data.csv === 'string' ? data.csv : '';
    const observedAt = isoOrNull(str(data.observed_at));
    if (!isSoramameCsv(csv)) {
      throw new SourceFormatError(
        'そらまめくん CSV の見出しを認識できませんでした',
      );
    }
    const rows = parseCsvRows(csv);
    if (!rows.length) {
      throw new SourceFormatError('そらまめくん CSV に測定局行がありません');
    }
    const out: EventInput[] = [];
    const seenStations = new Set<string>();
    for (const r of rows.slice(0, 10000)) {
      const pm25 = numInRange(num(r['PM2.5']), 0, 2000);
      if (pm25 === null || pm25 < SORAMAME_PM25_THRESHOLD) continue;
      const stationCode = (r['測定局コード'] ?? '').trim();
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(stationCode)) continue;
      if (seenStations.has(stationCode)) continue;
      seenStations.add(stationCode);
      const station = capText(r['測定局名称'] ?? '', 100);
      const severity: Severity =
        pm25 >= 85 ? 'high' : pm25 >= 70 ? 'medium' : 'low';
      out.push({
        sourceId: 'soramame',
        // ------------------------------------------------------
        // 観測局ごとに安定。次の時間別 CSV で閾値を下回ると
        // マーカーを閉じる（active set）。
        // ------------------------------------------------------
        externalId: `soramame-${stationCode}`,
        kind: 'air-quality',
        title: `PM2.5 ${station} ${pm25} µg/m³`.replace(/\s+/g, ' ').trim(),
        body: `PM2.5濃度は${pm25} µg/m³です（目安の${SORAMAME_PM25_THRESHOLD} µg/m³以上）。屋外での長時間の活動は控えめにしてください。`,
        region: str(r['市区町村名']),
        severity,
        occurredAt: observedAt,
        metadata: {
          pm25,
          stationCode,
          station: station || null,
          prefectureCode: capText(r['都道府県コード'] ?? '', 16) || null,
          municipality: capText(r['市区町村名'] ?? '', 100) || null,
        },
      });
    }
    return out;
  },
  parseActiveSet(raw) {
    // ----------------------------------------------------------
    // parse() は CSV ヘッダと観測局行を検証するため、成功した
    // parse はその時刻の全国集合全体である。
    // ----------------------------------------------------------
    return {
      events: soramameAdapter.parse(raw),
      coverage: {scopes: null, complete: true},
    };
  },
});
