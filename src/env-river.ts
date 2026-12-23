import type {EventInput, Severity} from '@atlas-earth-signal/earth-signal-core';
import {fetchText, num, parseJson, SourceFormatError} from './adapter.ts';
import type {FetchContext, SourceAdapter} from './adapter.ts';
import {
  arr,
  BoundedCache,
  capText,
  jstIsoOrNull,
  mapLimit,
  numInRange,
  obj,
  PREFECTURE_NAMES,
} from './shared.ts';
import type {Obj} from './shared.ts';

/**
 * 🌦️ 国土交通省「川の防災情報」。都道府県別水系インデックスから
 * 水系別現在値をシャード巡回で取得し、河川水位・雨量・ダム諸量の
 * スナップショットイベントにする。
 */

/*
 * 💡 川の防災情報（MLIT 河川水位）
 */
const KAWABOU_FILES = 'https://www.river.go.jp/kawabou/file/files';
const KAWABOU_SYSTEM = 'https://www.river.go.jp/kawabou/file/system';
// 💡 都道府県コード（北海道は101-105に分割、その他は prefNo*100+1）。
const KAWABOU_PREF_CODES: number[] = [
  101,
  102,
  103,
  104,
  105,
  ...Array.from({length: 46}, (_, i) => (i + 2) * 100 + 1),
];
const KAWABOU_SHARD_COUNT = 5;
// 📁 JIS コードによる都道府県名。tm ファイルはコードのみを持つため、
// 都道府県（水系が見つかったインデックス由来）が観測局マスタなしで
// 得られる最も具体的な可読地域である。
function kawabouPrefectureName(prefCode: number): string | null {
  // 💡 北海道サブコード101-105、その他は prefNo*100+1。
  const prefNo = prefCode < 200 ? 1 : Math.floor(prefCode / 100);
  return PREFECTURE_NAMES[prefNo - 1] ?? null;
}
// 💡 超過レベルコード（stgOvlvl）-> 状態名。高い順。
const KAWABOU_LEVEL_STATES: [number, string][] = [
  [90, '氾濫発生水位超過'],
  [70, '氾濫危険水位超過'],
  [50, '避難判断水位超過'],
  [20, '氾濫注意水位超過'],
  [10, '水防団待機水位超過'],
];

function kawabouStateName(ovlvl: number): string {
  for (const [threshold, name] of KAWABOU_LEVEL_STATES) {
    if (ovlvl >= threshold) return name;
  }
  return '平常';
}

/**
 * 📁 "2026/12/10 00:35" -> rsyslist 日付パス "20261210/0030/"（10分切り捨て）。
 */
function kawabouDatePath(crntObsTime: unknown): string {
  const m =
    typeof crntObsTime === 'string'
      ? crntObsTime.match(/^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})/)
      : null;
  if (!m || !jstIsoOrNull(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!)) {
    throw new SourceFormatError('川の防災情報の現在観測時刻を読めませんでした');
  }
  const minute = Math.floor(Number(m[5]) / 10) * 10;
  return `${m[1]}${m[2]}${m[3]}/${m[4]}${String(minute).padStart(2, '0')}/`;
}

/**
 * 🕐 観測時刻 "2026/12/10 00:30"（JST）-> ISO 8601、または null。
 */
function kawabouObsTimeIso(obsTime: unknown): string | null {
  const m =
    typeof obsTime === 'string'
      ? obsTime.match(/^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})/)
      : null;
  return m ? jstIsoOrNull(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!) : null;
}

/**
 * 💡 水系コードは数字列のみを URL とスコープへ使う。
 */
function validRsysCd(value: unknown): string | null {
  const text =
    typeof value === 'number' && Number.isInteger(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  return /^\d{1,12}$/.test(text) ? text : null;
}

/**
 * 💡 観測局コードは短い英数字列のみを受け付ける。
 */
function validStationCd(value: unknown): string | null {
  const text =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null;
}

/* 🌦️ 水系別ファイルは雨量・水質・積雪など未使用の観測種別も含み
   大きい（1水系で数百KB）。parse が使う項目だけへ射影してから
   束ね、生ペイロード保存とメモリの肥大を抑える。旧形式の
   バンドル（射影なし）も parse はそのまま読める。
 */
const KAWABOU_STG_FIELDS = ['obsFcd', 'stg', 'stgCcd', 'stgOvlvl', 'obsTime'];
const KAWABOU_RAIN_FIELDS = ['obsFcd', 'rn10m', 'rn10mCcd', 'obsTime'];
const KAWABOU_DAM_FIELDS = [
  'obsFcd',
  'obsTime',
  'storLvl',
  'storLvlCcd',
  'storPcntEff',
  'storPcntEffCcd',
  'storPcntIrr',
  'storPcntIrrCcd',
  'allSink',
  'allSinkCcd',
  'allDisch',
  'allDischCcd',
  'damdschLvl',
];
function slimKawabouTm(tm: Obj): Obj {
  const pick = (entry: unknown, fields: string[]): Obj => {
    const src = obj(entry);
    const out: Obj = {};
    for (const f of fields) if (f in src) out[f] = src[f];
    return out;
  };
  return {
    rvrInfo: arr(tm.rvrInfo)
      .slice(0, 500)
      .map(rawRvr => {
        const rvr = obj(rawRvr);
        const tmList = obj(rvr.tmList);
        return {
          rvrCd: rvr.rvrCd ?? null,
          tmList: {
            tmStg: arr(tmList.tmStg)
              .slice(0, 5000)
              .map(e => pick(e, KAWABOU_STG_FIELDS)),
            tmRn: arr(tmList.tmRn)
              .slice(0, 5000)
              .map(e => pick(e, KAWABOU_RAIN_FIELDS)),
            tmDam: arr(tmList.tmDam)
              .slice(0, 2000)
              .map(e => pick(e, KAWABOU_DAM_FIELDS)),
          },
        };
      }),
  };
}

/*
 * 📁 観測所マスタ（名称・基準水位）。tm ファイルはコードと現在値
 * しか持たないが、河川別の観測所一覧
 * （obslist/obs/rvrlist/{rvrCd}.json）の obsStg が観測所名と
 * 基準水位（rsrvStg=水防団待機、warnStg=氾濫注意、
 * spclWarnStg=避難判断（旧・特別警戒）、dngStg=氾濫危険、
 * fldStg=氾濫発生）を持ち、水系別の河川一覧
 * （obslist/idx/rsys/rsys/{rsysCd}.json）が水系名・河川名を持つ
 * （2026-12-23 実確認）。河川数は全国で万単位のため全件を毎回
 * 取得せず、超過中の河川を優先しつつ1回の取得上限内で未取得分を
 * 少しずつ温め、モジュール内キャッシュ（72時間）で再利用する。
 * マスタが無い観測所は名称・基準水位とも null のまま（捏造しない）。
 */
interface KawabouStationMaster {
  stationName: string | null;
  riverName: string | null;
  systemName: string | null;
  floodDangerLevelM: number | null;
  evacuationJudgmentLevelM: number | null;
  floodCautionLevelM: number | null;
  standbyLevelM: number | null;
  floodOccurrenceLevelM: number | null;
}
const KAWABOU_MASTER_TTL_MS = 72 * 3_600_000;
const KAWABOU_MASTER_NEGATIVE_TTL_MS = 6 * 3_600_000;
const KAWABOU_MASTER_FETCH_CAP = 240;
const kawabouRiverMasterCache = new BoundedCache<{
  storedAt: number;
  ok: boolean;
  stations: Map<string, KawabouStationMaster>;
}>(8192);
const kawabouSystemIndexCache = new BoundedCache<{
  storedAt: number;
  ok: boolean;
  systemName: string | null;
  riverNames: Map<string, string>;
}>(2048);

// 💡 マスタ名称は空でない短い文字列だけを受け付ける。
function masterName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = capText(value.trim(), 100);
  return text ? text : null;
}

// 💡 基準水位は現在水位と同じ範囲の有限数だけを受け付ける。
function masterLevel(value: unknown): number | null {
  return numInRange(num(value), -100, 1000);
}

// 📁 河川別観測所一覧を、観測所コード→名称・基準水位へ射影する。
function slimKawabouObsMaster(
  obs: Obj,
  riverName: string | null,
  systemName: string | null,
): Map<string, KawabouStationMaster> {
  const out = new Map<string, KawabouStationMaster>();
  const obsList = obj(obs.obsList);
  const base = {
    riverName,
    systemName,
    floodDangerLevelM: null,
    evacuationJudgmentLevelM: null,
    floodCautionLevelM: null,
    standbyLevelM: null,
    floodOccurrenceLevelM: null,
  };
  for (const raw of arr(obsList.obsStg).slice(0, 5000)) {
    const e = obj(raw);
    const code = validStationCd(e.obsFcd);
    if (!code || out.has(code)) continue;
    out.set(code, {
      ...base,
      stationName: masterName(e.obsNm),
      floodDangerLevelM: masterLevel(e.dngStg),
      evacuationJudgmentLevelM: masterLevel(e.spclWarnStg),
      floodCautionLevelM: masterLevel(e.warnStg),
      standbyLevelM: masterLevel(e.rsrvStg),
      floodOccurrenceLevelM: masterLevel(e.fldStg),
    });
  }
  for (const listName of ['obsRn', 'obsDam']) {
    for (const raw of arr(obsList[listName]).slice(0, 5000)) {
      const e = obj(raw);
      const code = validStationCd(e.obsFcd);
      if (!code || out.has(code)) continue;
      out.set(code, {...base, stationName: masterName(e.obsNm)});
    }
  }
  return out;
}

// 📁 バンドル内のマスタ（生ペイロード再処理でも来る）を検証する。
function parseStationMaster(raw: unknown): KawabouStationMaster | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = obj(raw);
  return {
    stationName: masterName(e.stationName),
    riverName: masterName(e.riverName),
    systemName: masterName(e.systemName),
    floodDangerLevelM: masterLevel(e.floodDangerLevelM),
    evacuationJudgmentLevelM: masterLevel(e.evacuationJudgmentLevelM),
    floodCautionLevelM: masterLevel(e.floodCautionLevelM),
    standbyLevelM: masterLevel(e.standbyLevelM),
    floodOccurrenceLevelM: masterLevel(e.floodOccurrenceLevelM),
  };
}

/**
 * 🌦️ 川の防災情報のアダプタ。水位・雨量・ダムを水系単位で巡回する。
 */
export const kawabouAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'kawabou',
  pollIntervalSec: 600,
  requiresCredential: false,
  async fetch(ctx: FetchContext) {
    // 🕐 現在時刻 -> 都道府県別水系インデックス -> 水系別現在値。
    // 全件走査は上流に過負荷をかけるため、各実行は
    // 10分タイムスロットでローテーションしながら水系の1/5を対象と
    // する（全量が揃うまで約50分）。全観測局が河川スナップショット
    // イベントになり、水防団待機水位以上（stgOvlvl >= 10）で
    // 重要度が上がる。ダム諸量は同じ水系別ファイルに同梱され
    // （tmList.tmDam、2026-12-12 に実確認）ダムスナップショット
    // イベントになるため、ダムのカバーで上流要求は増えない。
    const crnt = obj(
      parseJson(
        (await fetchText(ctx, `${KAWABOU_SYSTEM}/tmCrntTime.json`)).body,
      ),
    );
    const crntObsTime = crnt.crntObsTime ?? null;
    const datePath = kawabouDatePath(crntObsTime);

    const fetchJsonOrNull = async (url: string): Promise<Obj | null> => {
      try {
        return obj(parseJson((await fetchText(ctx, url, {}, 15_000)).body));
      } catch {
        // 🚨 ファイル単位の失敗。そのファイルだけを除外
        return null;
      }
    };

    const prefIndexes = await mapLimit(KAWABOU_PREF_CODES, 8, pc =>
      fetchJsonOrNull(`${KAWABOU_FILES}/obslist/idx/rsys/pref/${pc}.json`),
    );
    const partialErrors: string[] = [];
    const failedIndexes = prefIndexes.filter(idx => idx === null).length;
    if (failedIndexes > 0) {
      partialErrors.push(
        `水系索引 ${failedIndexes}/${KAWABOU_PREF_CODES.length} 件を取得できませんでした`,
      );
    }
    const rsysCodes: string[] = [];
    const seen = new Set<string>();
    const prefByRsys = new Map<string, string>();
    prefIndexes.forEach((idx, i) => {
      const prefName = kawabouPrefectureName(KAWABOU_PREF_CODES[i]!);
      for (const rawInfo of arr(idx?.rsysInfo).slice(0, 2000)) {
        const cd = validRsysCd(obj(rawInfo).rsysCd);
        if (cd && !seen.has(cd)) {
          seen.add(cd);
          rsysCodes.push(cd);
          if (prefName) prefByRsys.set(cd, prefName);
        }
      }
    });
    if (!rsysCodes.length) {
      throw new SourceFormatError(
        '川の防災情報の水系索引を1件も取得できませんでした',
      );
    }
    const slot = Math.floor(ctx.now.getTime() / 1000 / 600);
    const shard = slot % KAWABOU_SHARD_COUNT;
    const sorted = [...rsysCodes].sort((a, b) => Number(a) - Number(b));
    const targets = sorted.filter((_, i) => i % KAWABOU_SHARD_COUNT === shard);
    // ⚡ 射影はファイル取得直後に行い、全水系分の未射影オブジェクトを
    // 同時に保持しない（メモリ上限対策）。
    const tmLists = await mapLimit(targets, 8, async cd => {
      const tm = await fetchJsonOrNull(
        `${KAWABOU_FILES}/obslist/tm/rsyslist/${datePath}${cd}.json`,
      );
      return tm ? slimKawabouTm(tm) : null;
    });
    const systems = targets
      .map((cd, i) => ({
        rsys_cd: cd,
        prefecture: prefByRsys.get(String(cd)) ?? null,
        tm: tmLists[i] ?? null,
      }))
      .filter(s => s.tm);
    if (!systems.length) {
      throw new SourceFormatError(
        '川の防災情報の現在値を1水系も取得できませんでした',
      );
    }
    const failedSystems = targets.length - systems.length;
    if (failedSystems > 0) {
      partialErrors.push(
        `水系別現在値 ${failedSystems}/${targets.length} 件を取得できませんでした`,
      );
    }
    /*
     * 📁 観測所マスタの補完。対象シャードに現れた河川のうち、
     * 超過中（stgOvlvl>=10）の観測所を含む河川を最優先し、
     * 残りは未取得・期限切れ分を上限内で少しずつ温める。
     * マスタ取得の失敗は現在値の取得を壊さない（名称・基準水位が
     * null のままになるだけ）。
     */
    const nowMs = ctx.now.getTime();
    interface RiverNeed {
      rsysCd: string;
      riverCd: string;
      exceeding: boolean;
      stationCds: string[];
    }
    const riverNeeds = new Map<string, RiverNeed>();
    for (const system of systems) {
      for (const rawRvr of arr(obj(system.tm).rvrInfo).slice(0, 500)) {
        const rvr = obj(rawRvr);
        const riverCd = validRsysCd(rvr.rvrCd);
        if (!riverCd) continue;
        const tmList = obj(rvr.tmList);
        const stationCds: string[] = [];
        let exceeding = false;
        for (const rawEntry of arr(tmList.tmStg).slice(0, 5000)) {
          const e = obj(rawEntry);
          const code = validStationCd(e.obsFcd);
          if (code) stationCds.push(code);
          const ccd = e.stgCcd;
          const missing =
            ccd === null ||
            ccd === undefined ||
            (typeof ccd === 'number' && ccd >= 128);
          if (!missing && (numInRange(num(e.stgOvlvl), 0, 100) ?? 0) >= 10) {
            exceeding = true;
          }
        }
        for (const listName of ['tmRn', 'tmDam']) {
          for (const rawEntry of arr(tmList[listName]).slice(0, 5000)) {
            const code = validStationCd(obj(rawEntry).obsFcd);
            if (code) stationCds.push(code);
          }
        }
        if (!stationCds.length) continue;
        const prev = riverNeeds.get(riverCd);
        if (prev) {
          prev.exceeding = prev.exceeding || exceeding;
          prev.stationCds.push(...stationCds);
        } else {
          riverNeeds.set(riverCd, {
            rsysCd: system.rsys_cd,
            riverCd,
            exceeding,
            stationCds,
          });
        }
      }
    }
    const masterFresh = (riverCd: string): boolean => {
      const ent = kawabouRiverMasterCache.get(riverCd);
      if (!ent) return false;
      const ttl = ent.ok
        ? KAWABOU_MASTER_TTL_MS
        : KAWABOU_MASTER_NEGATIVE_TTL_MS;
      return nowMs - ent.storedAt < ttl;
    };
    const toFetch = [...riverNeeds.values()]
      .filter(need => !masterFresh(need.riverCd))
      .sort((a, b) => Number(b.exceeding) - Number(a.exceeding))
      .slice(0, KAWABOU_MASTER_FETCH_CAP);
    if (toFetch.length) {
      // 📁 河川名・水系名は水系別索引から。対象水系分だけ取得する。
      const systemCds = [...new Set(toFetch.map(need => need.rsysCd))];
      await mapLimit(systemCds, 8, async rsysCd => {
        const ent = kawabouSystemIndexCache.get(rsysCd);
        const ttl = ent?.ok
          ? KAWABOU_MASTER_TTL_MS
          : KAWABOU_MASTER_NEGATIVE_TTL_MS;
        if (ent && nowMs - ent.storedAt < ttl) return;
        const idx = await fetchJsonOrNull(
          `${KAWABOU_FILES}/obslist/idx/rsys/rsys/${rsysCd}.json`,
        );
        const riverNames = new Map<string, string>();
        for (const rawInfo of arr(idx?.rvrInfo).slice(0, 5000)) {
          const info = obj(rawInfo);
          const cd = validRsysCd(info.rvrCd);
          const name = masterName(info.rvrNm);
          if (cd && name) riverNames.set(cd, name);
        }
        kawabouSystemIndexCache.set(rsysCd, {
          storedAt: nowMs,
          ok: idx !== null,
          systemName: masterName(idx?.rsysNm),
          riverNames,
        });
      });
      await mapLimit(toFetch, 8, async need => {
        const obs = await fetchJsonOrNull(
          `${KAWABOU_FILES}/obslist/obs/rvrlist/${need.riverCd}.json`,
        );
        const sysIdx = kawabouSystemIndexCache.get(need.rsysCd);
        kawabouRiverMasterCache.set(need.riverCd, {
          storedAt: nowMs,
          ok: obs !== null,
          stations: obs
            ? slimKawabouObsMaster(
                obs,
                sysIdx?.riverNames.get(need.riverCd) ?? null,
                sysIdx?.systemName ?? null,
              )
            : new Map(),
        });
      });
    }
    // 📁 現在値に現れた観測所分だけをバンドルへ載せる。
    const enrichedSystems = systems.map(system => {
      const master: Record<string, KawabouStationMaster> = {};
      for (const rawRvr of arr(obj(system.tm).rvrInfo).slice(0, 500)) {
        const riverCd = validRsysCd(obj(rawRvr).rvrCd);
        if (!riverCd) continue;
        const need = riverNeeds.get(riverCd);
        const ent = kawabouRiverMasterCache.get(riverCd);
        if (!need || !ent?.ok) continue;
        for (const code of need.stationCds) {
          const station = ent.stations.get(code);
          if (station && !(code in master)) master[code] = station;
        }
      }
      return {...system, master};
    });
    return {
      body: JSON.stringify({
        crnt_obs_time: crntObsTime,
        systems: enrichedSystems,
        ...(partialErrors.length ? {partialErrors} : {}),
      }),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    const data = obj(parseJson(raw));
    const out: EventInput[] = [];
    const seenDams = new Set<string>();
    const seenStations = new Set<string>();
    for (const rawSystem of arr(data.systems).slice(0, 2000)) {
      const system = obj(rawSystem);
      const rsysCdValid = validRsysCd(system.rsys_cd);
      const rsysCd = rsysCdValid ? system.rsys_cd : null;
      const scopeKey = rsysCdValid ? `rsys:${rsysCdValid}` : 'rsys:unknown';
      const prefecture =
        typeof system.prefecture === 'string' &&
        PREFECTURE_NAMES.includes(system.prefecture)
          ? system.prefecture
          : null;
      // 📁 観測所マスタ（fetch が補完。無い観測所は null のまま）。
      const masterByStation = new Map<string, KawabouStationMaster>();
      const rawMaster = obj(system.master);
      for (const code of Object.keys(rawMaster).slice(0, 20000)) {
        const valid = validStationCd(code);
        const master = valid ? parseStationMaster(rawMaster[code]) : null;
        if (valid && master) masterByStation.set(valid, master);
      }
      for (const rawRvr of arr(obj(system.tm).rvrInfo).slice(0, 500)) {
        const rvr = obj(rawRvr);
        /*
         * 💡 河川水位（tmStg）: 全観測所スナップショット
         */
        // 📡 掲載された全観測局がイベント1件（dam と同じスナップ
        // ショット意味論。Webクライアントは river 全量シードと counts の
        // 突き合わせで網羅性を表示する）。平常・欠測は severity
        // info で、配信の既定しきい値（medium）未満のため
        // ダイジェストには入らない。超過分は従来どおり重要度を
        // 上げる（保守的に、決して high にはしない）。
        //
        // 平常時の title/body/occurredAt は水位値や観測時刻で
        // 変えない。値の変化は metadata.levelM のみに現れ、
        // 遷移は unchanged のまま（配信・SSE を起こさない）。
        // 無変更の再ポーリングでは metadata も同一となり
        // updatedAt は進まない。欠測局も値 null で残すため、
        // 欠測の出入りで閉鎖／再開を繰り返さない。
        for (const rawEntry of arr(obj(rvr.tmList).tmStg).slice(0, 5000)) {
          const e = obj(rawEntry);
          const code = validStationCd(e.obsFcd);
          if (!code || seenStations.has(code)) continue;
          seenStations.add(code);
          const ccd = e.stgCcd;
          const missing =
            ccd === null ||
            ccd === undefined ||
            (typeof ccd === 'number' && ccd >= 128);
          const ovlvl = missing ? null : numInRange(num(e.stgOvlvl), 0, 100);
          const exceeding = ovlvl !== null && ovlvl >= 10;
          const state = missing ? '欠測' : kawabouStateName(ovlvl ?? 0);
          const obsTime = typeof e.obsTime === 'string' ? e.obsTime : '';
          const severity: Severity = !exceeding
            ? 'info'
            : ovlvl! >= 50
              ? 'medium'
              : 'low';
          out.push({
            sourceId: 'kawabou',
            // 🕐 観測局ごとに安定。観測時刻はポーリングごとに変わり、
            // そのたびに新しいイベントを作ってはならない。リスト
            // からの不在で閉じる（active set、シャード範囲内）。
            externalId: `kawabou-${code}`,
            kind: 'river',
            title: prefecture
              ? `河川水位 ${prefecture} ${state}`
              : `河川水位 ${state}`,
            body: exceeding
              ? `${prefecture ? `${prefecture}の` : ''}河川観測所で水位は${num(e.stg) ?? '不明'}mとなり、` +
                `${state}の状態です。河川の増水に注意してください。`
              : missing
                ? `${prefecture ? `${prefecture}の` : ''}河川観測所は欠測中です。`
                : `${prefecture ? `${prefecture}の` : ''}河川観測所の水位は平常です。`,
            // 📁 名称・基準水位はマスタ補完分を metadata のみに載せ、
            // title/body/region は変えない（スナップショット安定性）。
            region: prefecture,
            severity,
            occurredAt: exceeding ? kawabouObsTimeIso(obsTime) : null,
            metadata: {
              ovlvl,
              state,
              rsysCd,
              riverCd: rvr.rvrCd ?? null,
              stationCd: code,
              levelM: missing ? null : num(e.stg),
              stationName: masterByStation.get(code)?.stationName ?? null,
              riverName: masterByStation.get(code)?.riverName ?? null,
              systemName: masterByStation.get(code)?.systemName ?? null,
              floodDangerLevelM:
                masterByStation.get(code)?.floodDangerLevelM ?? null,
              evacuationJudgmentLevelM:
                masterByStation.get(code)?.evacuationJudgmentLevelM ?? null,
              floodCautionLevelM:
                masterByStation.get(code)?.floodCautionLevelM ?? null,
              standbyLevelM: masterByStation.get(code)?.standbyLevelM ?? null,
              floodOccurrenceLevelM:
                masterByStation.get(code)?.floodOccurrenceLevelM ?? null,
              // 🌊 互換DTOは thresholds.{standby,caution,refuge,danger,
              // flood} を読む。表示用DTO用の *LevelM キーだけでは
              // 互換側で基準水位が全て null になるため両形で載せる。
              thresholds: {
                standby: masterByStation.get(code)?.standbyLevelM ?? null,
                caution: masterByStation.get(code)?.floodCautionLevelM ?? null,
                refuge:
                  masterByStation.get(code)?.evacuationJudgmentLevelM ?? null,
                danger: masterByStation.get(code)?.floodDangerLevelM ?? null,
                flood: masterByStation.get(code)?.floodOccurrenceLevelM ?? null,
              },
              scopeKey,
            },
          });
        }
        /*
         * 🌦️ 雨量（tmRn）: river metric=rain スナップショット
         */
        // 🌦️ a2s の river 全量（約1.4万件）は水位観測局だけでは
        // 届かず、雨量観測局（metric=rain）を含む。同じ水系別
        // ファイルに同梱されるため上流要求は増えない。常時 info
        // で、平常時の内容安定・欠測 null は水位と同じ扱い。
        for (const rawEntry of arr(obj(rvr.tmList).tmRn).slice(0, 5000)) {
          const e = obj(rawEntry);
          const code = validStationCd(e.obsFcd);
          if (!code || seenStations.has(`rain:${code}`)) continue;
          seenStations.add(`rain:${code}`);
          const ccd = e.rn10mCcd;
          const missing =
            ccd === null ||
            ccd === undefined ||
            (typeof ccd === 'number' && ccd >= 128);
          const state = missing ? '欠測' : '平常';
          out.push({
            sourceId: 'kawabou',
            externalId: `kawabou-rain-${code}`,
            kind: 'river',
            title: prefecture
              ? `河川雨量 ${prefecture} ${state}`
              : `河川雨量 ${state}`,
            body: missing
              ? `${prefecture ? `${prefecture}の` : ''}雨量観測所は欠測中です。`
              : `${prefecture ? `${prefecture}の` : ''}雨量観測所の観測値です。`,
            region: prefecture,
            severity: 'info',
            occurredAt: null,
            metadata: {
              ovlvl: null,
              state,
              stateSeverity: 0,
              metric: 'rain',
              rsysCd,
              riverCd: rvr.rvrCd ?? null,
              stationCd: code,
              levelM: null,
              value: missing ? null : numInRange(num(e.rn10m), 0, 1000),
              rain10m: missing ? null : numInRange(num(e.rn10m), 0, 1000),
              stationName: masterByStation.get(code)?.stationName ?? null,
              riverName: masterByStation.get(code)?.riverName ?? null,
              systemName: masterByStation.get(code)?.systemName ?? null,
              scopeKey,
            },
          });
        }
        /*
         * 💡 ダム諸量（tmDam）
         */
        // 📁 スナップショット意味論（tide と同様）。掲載された各ダムが
        // イベント1件で、その水系シャードが読まれたとき（約50分ごと）
        // に更新され、その水系リストからの不在で閉じる（active set、
        // 河川と同じスコープ）。値を信頼するのは品質コード（…Ccd）が
        // 0の場合のみ。実データは欠測／該当なしの量に代用ゼロ付きで
        // 140/160/190 を使うため、それらを本物のゼロと読んでは決して
        // ならない。ダム／河川／水系名はマスタ補完分のみ載せる。
        for (const rawEntry of arr(obj(rvr.tmList).tmDam).slice(0, 2000)) {
          const e = obj(rawEntry);
          const code = validStationCd(e.obsFcd);
          if (!code || seenDams.has(code)) continue;
          seenDams.add(code);
          const valid = (value: unknown, ccd: unknown): number | null =>
            ccd === 0 ? numInRange(num(value), -10000, 100000) : null;
          const storageLevel = valid(e.storLvl, e.storLvlCcd);
          const storageRateEff = valid(e.storPcntEff, e.storPcntEffCcd);
          const storageRateIrr = valid(e.storPcntIrr, e.storPcntIrrCcd);
          const storageRate = storageRateEff ?? storageRateIrr;
          const inflow = valid(e.allSink, e.allSinkCcd);
          const outflow = valid(e.allDisch, e.allDischCcd);
          const discharging = outflow !== null && outflow > 0;
          // 🕐 時刻が読めなくても掲載自体は残す（不在として閉じない）。
          const observedAt =
            kawabouObsTimeIso(e.obsTime) ??
            kawabouObsTimeIso(data.crnt_obs_time);
          const dischargeLabel =
            outflow === null
              ? '放流状況不明'
              : discharging
                ? '放流中'
                : '放流なし';
          const facts = [
            storageLevel !== null ? `貯水位${storageLevel}m` : null,
            storageRate !== null ? `貯水率${storageRate}%` : null,
            inflow !== null ? `流入量${inflow}m³/s` : null,
            outflow !== null ? `全放流量${outflow}m³/s` : null,
          ]
            .filter(Boolean)
            .join('、');
          out.push({
            sourceId: 'kawabou',
            externalId: `kawabou-dam-${code}`,
            kind: 'dam',
            title: prefecture
              ? `ダム情報 ${prefecture} ${dischargeLabel}`
              : `ダム情報 ${dischargeLabel}`,
            body:
              `${prefecture ? `${prefecture}の` : ''}ダムは${dischargeLabel}です` +
              `${facts ? `（${facts}）` : ''}。` +
              '放流時は下流の水位上昇に注意してください。',
            region: prefecture,
            severity: 'info',
            occurredAt: observedAt,
            metadata: {
              // 💡 a2s互換のスナップショットフィールド。
              damCode: code,
              observedAt,
              discharging,
              name: masterByStation.get(code)?.stationName ?? null,
              stationName: masterByStation.get(code)?.stationName ?? null,
              riverName: masterByStation.get(code)?.riverName ?? null,
              systemName: masterByStation.get(code)?.systemName ?? null,
              storageLevel,
              storageRate,
              inflow,
              outflow,
              storageRateKind:
                storageRateEff !== null
                  ? 'effective'
                  : storageRateIrr !== null
                    ? 'irrigation'
                    : null,
              dischargeLevel: num(e.damdschLvl),
              rsysCd,
              riverCd: rvr.rvrCd ?? null,
              scopeKey,
            },
          });
        }
      }
    }
    return out;
  },
  parseActiveSet(raw) {
    // 🕐 coverage ＝今回のポーリングで現在値を読めた水系（5分割の
    // うち1シャード）。全観測局・全ダムがスナップショットとして
    // present になるため、閉じるのはリスト自体から消えたもの
    // だけである。
    const data = obj(parseJson(raw));
    const scopes = [
      ...new Set(
        arr(data.systems)
          .map(sys => validRsysCd(obj(sys).rsys_cd))
          .filter((cd): cd is string => cd !== null)
          .map(cd => `rsys:${cd}`),
      ),
    ];
    const partialErrors = arr(data.partialErrors).filter(
      (e): e is string => typeof e === 'string',
    );
    return {
      events: kawabouAdapter.parse(raw),
      coverage: scopes.length
        ? {
            scopes,
            complete: false,
            ...(partialErrors.length ? {partialErrors} : {}),
          }
        : null,
    };
  },
});
