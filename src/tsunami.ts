import type {EventInput} from '@atlas-earth-signal/earth-signal-core';
import {
  arr,
  BoundedCache,
  capText,
  decodeHtmlEntities,
  isoOrNull,
  obj,
  xmlTagText,
} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 津波電文（VTSE41/42 津波警報・注意報・予報、VTSE51/53 津波情報）
 * の構造化解析と、新旧電文の同一性判定。
 *
 * 気象庁「配信資料に関する技術情報第686号」（令和8年11月13日）に
 * より、令和9年3月頃から VTSE42（津波警報・注意報・予報b）と
 * VTSE53（津波情報b）が配信開始予定である。新電文は現行の
 * VTSE41 / VTSE51 に対して、Body/Tsunami/Forecast/Item/Area 内へ
 * 以下の2タグを追加したもので、それ以外の構造は現行どおりである。
 * - <City>（繰り返し）: 全津波予報区について対応する市町村名等
 *   （Name / Code。複数予報区に跨る市町村は分割コードが振られる）
 * - <AreaDetail>: 必要な予報区について、対応する地域や予報区境界
 *   等の補足説明（例: 愛知県外海「伊良湖岬から東の太平洋沿岸」）
 * あわせて管理部 Title が「…b」になり、InfoKindVersion が
 * 1.0_1 から 1.1_0 へ上がる。現行電文は当面並行配信されるため、
 * 同一発表が新旧両形式で届く。同一発表を2イベント・2通知に
 * しないよう、同一性は旧電文コードへ寄せた正規形で判定し、
 * 情報量の多い新電文（b）を優先する。
 * サンプル電文は同技術情報時点で未提供（「準備でき次第提供」）
 * のため、City の繰り返し回数や AreaDetail の出現条件など
 * 細部は別紙の電文構造例に基づく推測を含む。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * 新旧電文コードの対応（新 -> 現行）。
 * ------------------
 */
const TSUNAMI_NEW_TO_CURRENT: Readonly<Record<string, string>> = Object.freeze({
  VTSE42: 'VTSE41',
  VTSE53: 'VTSE51',
});

/**
 * ------------------
 * 新電文（b）かどうか。
 * ------------------
 */
export function isNewTsunamiTelegramCode(
  code: string | null | undefined,
): boolean {
  return code !== null && code !== undefined && code in TSUNAMI_NEW_TO_CURRENT;
}

/**
 * ------------------------------------------------------------------
 * 津波電文コードを現行コードへ寄せた正規形。新旧どちらの形式で
 * 届いても同じ発表は同じ正規形になる。対応表にないコード
 * （VTSE52 沖合の津波観測に関する情報など）はそのまま返す。
 * ------------------------------------------------------------------
 */
export function canonicalTsunamiTelegramCode(
  code: string | null | undefined,
): string | null {
  if (!code) return null;
  return TSUNAMI_NEW_TO_CURRENT[code] ?? code;
}

/**
 * ------------------------------------------------------------------
 * 電文 URL（Atom エントリ id 等）中の新電文コードを現行コードへ
 * 置換した正規形 URL。externalId に使うことで、新電文だけが届いた
 * 場合も現行電文と同じ行へ入り、旧電文の既存行とも一致する。
 * ------------------------------------------------------------------
 */
export function canonicalTsunamiTelegramUrl(url: string): string {
  return url.replace(
    /_(VTSE42|VTSE53)_/g,
    (_whole, code: string) => `_${TSUNAMI_NEW_TO_CURRENT[code]}_`,
  );
}

/**
 * ------------------------------------------------------------------
 * 管理部 Title の新旧表記（「津波警報・注意報・予報a/b」
 * 「津波情報a/b」）を接尾辞なしへ寄せる。新旧で title が変わると
 * 内容ハッシュが動き、同一発表の更新通知になってしまうためである。
 * ------------------------------------------------------------------
 */
export function normalizeTsunamiTelegramTitle(
  title: string | null,
): string | null {
  if (!title) return title;
  return title.replace(/^(津波警報・注意報・予報|津波情報)[ab]$/, '$1');
}

/**
 * ------------------
 * 津波電文の発表同一性（Head部由来）。
 * ------------------
 */
export interface TsunamiAnnouncementIdentity {
  /**
   * ------------------
   * Head/EventID（地震ごとの系列ID）。
   * ------------------
   */
  eventId: string | null;
  /**
   * ------------------
   * Head/Serial（報番号）。VTSE41/42 では空のことがある。
   * ------------------
   */
  serial: number | null;
  /**
   * ------------------
   * Head/ReportDateTime（発表時刻、ISO 8601 原表記）。
   * ------------------
   */
  reportDateTime: string | null;
}

/**
 * ------------------------------------------------------------------
 * 津波電文 XML の Head 部から発表同一性を読む。新旧電文は同一発表
 * で EventID・Serial・ReportDateTime が一致する（技術情報第686号
 * 別紙の構造例）ため、これらが新旧重複判定の鍵になる。
 * ------------------------------------------------------------------
 */
export function parseTsunamiAnnouncementIdentity(
  xml: string,
): TsunamiAnnouncementIdentity {
  const serialRaw = xmlTagText(xml, 'Serial');
  const serialNum = serialRaw ? Number(serialRaw) : NaN;
  return {
    eventId: xmlTagText(xml, 'EventID'),
    serial: Number.isInteger(serialNum) && serialNum >= 0 ? serialNum : null,
    reportDateTime: isoOrNull(xmlTagText(xml, 'ReportDateTime')),
  };
}

/**
 * ------------------
 * 津波予報区に対応する市町村等1件（新電文の City）。
 * ------------------
 */
export interface TsunamiCity {
  /**
   * ------------------
   * 市町村名等（分割市町村は「豊橋市（太平洋沿岸）」等）。
   * ------------------
   */
  name: string;
  /**
   * ------------------
   * 市町村等コード（気象・地震・火山情報／市町村等）。
   * ------------------
   */
  code: string | null;
}

/**
 * ------------------
 * 津波予報区1件分の予報（Forecast/Item 由来）。
 * ------------------
 */
export interface TsunamiForecastArea {
  /**
   * ------------------
   * 津波予報区名。
   * ------------------
   */
  name: string;
  /**
   * ------------------
   * 津波予報区コード。
   * ------------------
   */
  code: string | null;
  /**
   * ------------------
   * 互換DTOの grade 語彙（MajorWarning/Warning/Watch/Forecast等）。
   * ------------------
   */
  grade: string;
  /**
   * ------------------
   * 警報等の名称（例: 大津波警報：発表）。
   * ------------------
   */
  kindName: string | null;
  /**
   * ------------------
   * 警報等のコード（00/50/51/52/53/60/62/71/72/73）。
   * ------------------
   */
  kindCode: string | null;
  /**
   * ------------------
   * 変更前の警報等の名称。
   * ------------------
   */
  lastKindName: string | null;
  /**
   * ------------------
   * 予想される津波の高さの表示（description、例: 3m/巨大）。
   * ------------------
   */
  maxHeightLabel: string | null;
  /**
   * ------------------
   * 予想される津波の高さ（m）。数値でない場合（巨大等）は null。
   * ------------------
   */
  maxHeightValue: number | null;
  /**
   * ------------------
   * 第一波の到達予想時刻（ISO 8601 原表記）。無い場合は null。
   * ------------------
   */
  arrivalTime: string | null;
  /**
   * ------------------
   * 到達予想の表示（到達中推測等の Condition、無ければ時刻）。
   * ------------------
   */
  arrivalLabel: string | null;
  /**
   * ------------------
   * 対応する地域・予報区境界等の補足説明（新電文の AreaDetail）。
   * ------------------
   */
  areaDetail: string | null;
  /**
   * ------------------
   * 対応する市町村名等（新電文の City。現行電文では空）。
   * ------------------
   */
  cities: TsunamiCity[];
}

/**
 * ------------------
 * 津波電文詳細から読めた項目。
 * ------------------
 */
export interface TsunamiDetail {
  /**
   * ------------------
   * 予報区ごとの予報。津波なし（コード00）の区は含めない。
   * ------------------
   */
  areas: TsunamiForecastArea[];
  /**
   * ------------------
   * 全予報区を通じた最大の grade。対象区が無ければ null。
   * ------------------
   */
  grade: string | null;
  /**
   * ------------------
   * 警報・注意報が全て解除された発表かどうか。
   * ------------------
   */
  cancelled: boolean;
}

/*
 * ------------------
 * 保持上限。津波予報区は66区、市町村は1区あたりでも有限。
 * ------------------
 */
const TSUNAMI_AREAS_CAP = 128;
const TSUNAMI_CITIES_CAP = 128;

/*
 * ------------------
 * 警報等コードから互換DTOの grade 語彙への対応。
 * ------------------
 */
const GRADE_BY_KIND_CODE: Readonly<Record<string, string>> = Object.freeze({
  '50': 'Cancelled',
  '51': 'Warning',
  '52': 'MajorWarning',
  '53': 'MajorWarning',
  '60': 'Cancelled',
  '62': 'Watch',
  '71': 'Forecast',
  '72': 'Forecast',
  '73': 'Forecast',
});

/*
 * ------------------
 * grade の強さ順位（最大 grade の判定用）。
 * ------------------
 */
const GRADE_RANK: Readonly<Record<string, number>> = Object.freeze({
  Cancelled: 0,
  Forecast: 1,
  Watch: 2,
  Warning: 3,
  MajorWarning: 4,
});

/**
 * ------------------
 * 警報等コード（無ければ名称）から grade を決める。推測はしない。
 * ------------------
 */
function gradeOf(kindCode: string | null, kindName: string | null): string {
  if (kindCode && GRADE_BY_KIND_CODE[kindCode]) {
    return GRADE_BY_KIND_CODE[kindCode];
  }
  const name = kindName ?? '';
  if (name.includes('大津波警報')) return 'MajorWarning';
  if (name.includes('津波警報')) return 'Warning';
  if (name.includes('津波注意報')) return 'Watch';
  if (name.includes('津波予報')) return 'Forecast';
  if (name.includes('解除')) return 'Cancelled';
  return 'Unknown';
}

/**
 * ------------------
 * 名前空間接頭辞の有無を問わずタグ本文のブロックを全て取り出す。
 * ------------------
 */
function xmlBlocks(tag: string, src: string): string[] {
  return [
    ...src.matchAll(
      new RegExp(
        `<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`,
        'g',
      ),
    ),
  ].map(m => m[1]!);
}

/**
 * ------------------
 * 到達予想時刻を表示用 HH:mm（JST）へ整える。
 * ------------------
 */
function arrivalClockLabel(iso: string): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const jst = new Date(ms + 9 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(jst.getUTCHours())}:${p(jst.getUTCMinutes())}`;
}

/**
 * ------------------------------------------------------------------
 * 津波電文 XML の Body/Tsunami/Forecast/Item を予報区ごとに解析
 * する。現行電文（VTSE41/51）では City / AreaDetail が無いため
 * cities は空、areaDetail は null になるだけで、他の項目は同じに
 * 読める。Forecast が無い電文（津波観測に関する情報の Observation
 * のみ等）は areas 空で返す。
 * ------------------------------------------------------------------
 */
export function parseTsunamiDetail(xml: string): TsunamiDetail {
  const tsunami = xmlBlocks('Tsunami', xml)[0] ?? '';
  const forecast = xmlBlocks('Forecast', tsunami)[0] ?? '';
  const areas: TsunamiForecastArea[] = [];
  let cancelled = false;
  for (const item of xmlBlocks('Item', forecast)) {
    const areaBlock = xmlBlocks('Area', item)[0] ?? '';
    const name = xmlTagText(areaBlock, 'Name');
    if (!name) continue;
    const category = xmlBlocks('Category', item)[0] ?? '';
    const kindBlock = xmlBlocks('Kind', category)[0] ?? '';
    const lastKindBlock = xmlBlocks('LastKind', category)[0] ?? '';
    const kindName = xmlTagText(kindBlock, 'Name');
    const kindCode = xmlTagText(kindBlock, 'Code');
    // --------------------------------------------------------------
    // 津波なし（00）の予報区は対象外。解除（50/60）は「解除された」
    // こと自体が情報のため残し、発表全体の cancelled 判定にも使う。
    // --------------------------------------------------------------
    if (kindCode === '00' || kindName === '津波なし') continue;
    const grade = gradeOf(kindCode, kindName);
    if (grade === 'Cancelled') cancelled = true;
    const firstHeight = xmlBlocks('FirstHeight', item)[0] ?? '';
    const arrivalTime = isoOrNull(xmlTagText(firstHeight, 'ArrivalTime'));
    const arrivalCondition = xmlTagText(firstHeight, 'Condition');
    const maxHeight = xmlBlocks('MaxHeight', item)[0] ?? '';
    const heightMatch = maxHeight.match(
      /<(?:[\w.-]+:)?TsunamiHeight\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?TsunamiHeight>/,
    );
    const heightAttrs = heightMatch?.[1] ?? '';
    const heightText = heightMatch
      ? decodeHtmlEntities(heightMatch[2]!.replace(/<[^>]+>/g, '')).trim()
      : null;
    const heightValue =
      heightText !== null && /^\d+(?:\.\d+)?$/.test(heightText)
        ? Number(heightText)
        : null;
    const description = heightAttrs.match(/\bdescription="([^"]*)"/)?.[1];
    const cities: TsunamiCity[] = [];
    for (const cityBlock of xmlBlocks('City', areaBlock)) {
      const cityName = xmlTagText(cityBlock, 'Name');
      if (!cityName) continue;
      cities.push({
        name: capText(cityName, 100),
        code: xmlTagText(cityBlock, 'Code'),
      });
      if (cities.length >= TSUNAMI_CITIES_CAP) break;
    }
    const areaDetail = xmlTagText(areaBlock, 'AreaDetail');
    areas.push({
      name: capText(name, 100),
      code: xmlTagText(areaBlock, 'Code'),
      grade,
      kindName: kindName ? capText(kindName, 100) : null,
      kindCode,
      lastKindName: xmlTagText(lastKindBlock, 'Name'),
      maxHeightLabel: description
        ? capText(decodeHtmlEntities(description), 50)
        : heightValue !== null
          ? `${heightValue}m`
          : null,
      maxHeightValue: heightValue,
      arrivalTime,
      arrivalLabel: arrivalCondition
        ? capText(arrivalCondition, 100)
        : arrivalTime
          ? arrivalClockLabel(arrivalTime)
          : null,
      areaDetail: areaDetail ? capText(areaDetail, 300) : null,
      cities,
    });
    if (areas.length >= TSUNAMI_AREAS_CAP) break;
  }
  let grade: string | null = null;
  for (const area of areas) {
    if (
      grade === null ||
      (GRADE_RANK[area.grade] ?? -1) > (GRADE_RANK[grade] ?? -1)
    ) {
      grade = area.grade;
    }
  }
  return {
    areas,
    grade,
    // --------------------------------------------------------------
    // 解除区だけの発表を cancelled とする。警報継続区と解除区が
    // 混在する切替発表では全体は解除ではない。
    // --------------------------------------------------------------
    cancelled: cancelled && areas.every(area => area.grade === 'Cancelled'),
  };
}

/**
 * ------------------------------------------------------------------
 * 生ペイロードへ埋め込んだ JSON から津波詳細を復元する。形が
 * 壊れていれば null（見出しのみのイベントとして扱う）。
 * ------------------------------------------------------------------
 */
export function validateTsunamiDetail(value: unknown): TsunamiDetail | null {
  const root = obj(value);
  if (!Array.isArray(root.areas)) return null;
  const areas: TsunamiForecastArea[] = [];
  for (const rawArea of arr(root.areas).slice(0, TSUNAMI_AREAS_CAP)) {
    const a = obj(rawArea);
    if (typeof a.name !== 'string' || !a.name) continue;
    const cities: TsunamiCity[] = [];
    for (const rawCity of arr(a.cities).slice(0, TSUNAMI_CITIES_CAP)) {
      const c = obj(rawCity);
      if (typeof c.name !== 'string' || !c.name) continue;
      cities.push({
        name: capText(c.name, 100),
        code: typeof c.code === 'string' ? c.code : null,
      });
    }
    const strOrNull = (v: unknown): string | null =>
      typeof v === 'string' && v ? v : null;
    areas.push({
      name: capText(a.name, 100),
      code: strOrNull(a.code),
      grade: strOrNull(a.grade) ?? 'Unknown',
      kindName: strOrNull(a.kindName),
      kindCode: strOrNull(a.kindCode),
      lastKindName: strOrNull(a.lastKindName),
      maxHeightLabel: strOrNull(a.maxHeightLabel),
      maxHeightValue:
        typeof a.maxHeightValue === 'number' &&
        Number.isFinite(a.maxHeightValue)
          ? a.maxHeightValue
          : null,
      arrivalTime: isoOrNull(strOrNull(a.arrivalTime)),
      arrivalLabel: strOrNull(a.arrivalLabel),
      areaDetail: strOrNull(a.areaDetail),
      cities,
    });
  }
  return {
    areas,
    grade: typeof root.grade === 'string' && root.grade ? root.grade : null,
    cancelled: root.cancelled === true,
  };
}

/**
 * ------------------------------------------------------------------
 * 津波詳細をイベントへ反映する。予報区・grade・市町村名・補足説明
 * は metadata.areas / metadata.grade / metadata.cancelled に保持し、
 * 互換DTOがそのまま出力する。本文（body）へは混ぜない: 新旧電文で
 * 本文が変わると内容ハッシュが動き、同一発表の再通知になるためで
 * ある。対象区が読めなかった場合はイベントを変えない。
 * ------------------------------------------------------------------
 */
export function applyTsunamiDetail(
  event: EventInput,
  detail: TsunamiDetail,
): EventInput {
  if (!detail.areas.length) return event;
  return {
    ...event,
    metadata: {
      ...event.metadata,
      areas: detail.areas,
      ...(detail.grade ? {grade: detail.grade} : {}),
      cancelled: detail.cancelled,
    },
  };
}

/*
 * ------------------
 * 電文 URL は不変だがフィードの窓は進むため、LRU で上限を保つ。
 * ------------------
 */
const tsunamiDetailCache = new BoundedCache<TsunamiDetail>(1000);

/**
 * ------------------
 * 津波詳細XMLの解析結果キャッシュを読む。なければ undefined。
 * ------------------
 */
export function tsunamiDetailCacheGet(url: string): TsunamiDetail | undefined {
  return tsunamiDetailCache.get(url);
}

/**
 * ------------------
 * 津波詳細XMLの解析結果をキャッシュへ入れる。
 * ------------------
 */
export function tsunamiDetailCacheSet(
  url: string,
  detail: TsunamiDetail,
): void {
  tsunamiDetailCache.set(url, detail);
}

/**
 * ------------------------------------------------------------------
 * dmdata 経路の新旧重複抑止。新電文（b）を処理済みの発表について、
 * 後から届いた現行電文（a）は市町村名等を持たない劣化コピーで
 * あり、同じ行を上書きすると情報が後退し updatedAt も進むため
 * 捨てる。逆順（a が先）では a を処理し、b が同じ externalId の
 * 更新として市町村名等を補う（本文不変のため再通知にはならない）。
 * プロセス再起動で記録は消えるが、WebSocket は過去電文を再送
 * しないため実害はない。
 * ------------------------------------------------------------------
 */
const seenNewTsunamiAnnouncements = new BoundedCache<true>(512);

/**
 * ------------------
 * 新電文を処理済みとして記録し、現行電文が劣化コピーなら true。
 * ------------------
 */
export function isSupersededTsunamiTelegram(
  announcementKey: string,
  code: string | null | undefined,
): boolean {
  if (isNewTsunamiTelegramCode(code)) {
    seenNewTsunamiAnnouncements.set(announcementKey, true);
    return false;
  }
  return seenNewTsunamiAnnouncements.get(announcementKey) === true;
}
