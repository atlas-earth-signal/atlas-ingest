import {gunzipSync} from 'node:zlib';
import type {EventInput, Kind} from '@atlas-earth-signal/earth-signal-core';
import {
  fetchBytesWithPolicy,
  num,
  parseJson,
  SourceFormatError,
  SourceHttpError,
  str,
} from './adapter.ts';
import type {FetchContext} from './adapter.ts';
import {
  capText,
  decodeHtmlEntities,
  depthOrNull,
  isoOrNull,
  latitudeOrNull,
  longitudeOrNull,
  magnitudeOrNull,
  obj,
  telegramRegionFromHeadline,
} from './shared.ts';
import type {Obj} from './shared.ts';
import {
  canonicalTsunamiTelegramCode,
  isSupersededTsunamiTelegram,
  normalizeTsunamiTelegramTitle,
  parseTsunamiAnnouncementIdentity,
  parseTsunamiDetail,
} from './tsunami.ts';

/**
 * ------------------------------------------------------------------
 * dmdata.jp（dmdss）ソケット作成と電文変換。チケット URL と
 * API キーは記録・保存しない。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * dmdss (dmdata.jp)
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * dmdata.jp API v2（Project DM-D.S.S）。公式リファレンスどおり。
 * - POST https://api.dmdata.jp/v2/socket でソケットを作成する。認証は
 *   API キーをユーザー名、空パスワードとする HTTP Basic（決して
 *   クエリパラメータにしない）。JSON body は classifications +
 *   appName を持つ。
 * - 応答の websocket.url は短命のチケット付き wss URL。決して
 *   記録・保存してはならない。
 * - サーバは type=start、次に type=ping（同じ pingId で type=pong と
 *   応答）と type=data 電文を送る。data メッセージは classification /
 *   head（type、author、time、eventId、serial、headline）/ body /
 *   format / compression / encoding を持つ。format=xml の body は
 *   JMA XML、compression=gzip の body は base64 エンコード gzip。
 * 認証情報の環境変数名は ATLAS_DMDSS_API_KEY
 * （classifications 上書き: ATLAS_DMDSS_CLASSIFICATIONS）。
 * ------------------------------------------------------------------
 */
export const DMDSS_CREDENTIAL_KEY = 'ATLAS_DMDSS_API_KEY';
/**
 * ------------------
 * dmdata 分類上書きを読む環境変数名。
 * ------------------
 */
export const DMDSS_CLASSIFICATIONS_KEY = 'ATLAS_DMDSS_CLASSIFICATIONS';
/**
 * ------------------
 * dmdata API の基底URL。ソケット作成先の決定に使う。
 * ------------------
 */
export const DMDSS_API_BASE = 'https://api.dmdata.jp/v2';
/**
 * ------------------------------------------------------------------
 * dmdata.jp が提供する全配信区分（公式リファレンスの
 * classifications 一覧）。区分ごとに契約（スコープ）が必要で、
 * 未契約区分を1つでも含むソケット作成は全体が403で失敗する
 * （2026-12-14 本番契約で実測: 火山・気象・定時を含む指定は
 * "Insufficient scope" で全件拒否）。契約済み区分は
 * ATLAS_DMDSS_CLASSIFICATIONS で明示指定する。
 * - eew.forecast: 緊急地震（予報）— EEW全報（VXSE43/44/45）
 * - eew.warning: 緊急地震（警報）— 警報級のみ（VXSE43）。
 *   eew.forecast の部分集合で、併購読時は同一電文が重複到着するが
 *   系列externalIdが同じため同一行へ吸収される。
 * - telegram.earthquake: 地震・津波関連
 * - telegram.volcano: 火山関連
 * - telegram.weather: 気象警報・注意報関連
 * - telegram.scheduled: 定時関連（天気予報・週間予報等）
 * ------------------------------------------------------------------
 */
export const DMDSS_ALL_CLASSIFICATIONS: readonly string[] = Object.freeze([
  'eew.forecast',
  'eew.warning',
  'telegram.earthquake',
  'telegram.volcano',
  'telegram.weather',
  'telegram.scheduled',
]);
/**
 * ------------------------------------------------------------------
 * 既定で購読する dmdata 分類（地震・津波電文と緊急地震速報の
 * 予報・警報）。火山・気象・定時区分は契約が無いアカウントでは
 * ソケット作成全体を403で落とすため既定に含めない。契約済みの
 * 場合は ATLAS_DMDSS_CLASSIFICATIONS に全区分を列挙する。
 * ------------------------------------------------------------------
 */
export const DMDSS_DEFAULT_CLASSIFICATIONS: readonly string[] = Object.freeze([
  'telegram.earthquake',
  'eew.forecast',
  'eew.warning',
]);
const DMDSS_APP_NAME = 'ATLAS';

/**
 * ------------------
 * classifications 上書き環境変数値を解析する。空は既定集合を意味する。
 * ------------------
 */
export function parseDmdssClassifications(
  raw: string | null | undefined,
): string[] {
  const items = [
    ...new Set(
      (raw ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(s => /^[a-z0-9_.-]{1,64}$/.test(s)),
    ),
  ].slice(0, 20);
  return items.length ? items : [...DMDSS_DEFAULT_CLASSIFICATIONS];
}

/**
 * ------------------
 * ソケット作成要求を組み立てる。不正な分類は落とし最大20件に絞る。
 * ------------------
 */
export function buildDmdssSocketRequest(
  classifications: readonly string[] = DMDSS_DEFAULT_CLASSIFICATIONS,
): {classifications: string[]; appName: string} {
  const items = [
    ...new Set(classifications.filter(s => /^[a-z0-9_.-]{1,64}$/.test(s))),
  ].slice(0, 20);
  return {
    classifications: items.length ? items : [...DMDSS_DEFAULT_CLASSIFICATIONS],
    appName: DMDSS_APP_NAME,
  };
}

/**
 * ------------------
 * dmdata ソケット作成の任意指定。APIキーはヘッダでのみ送る。
 * ------------------
 */
export interface DmdssSocketOptions {
  apiKey: string;
  classifications?: readonly string[];
  fetchFn?: typeof fetch;
  userAgent?: string;
  apiBase?: string;
  timeoutMs?: number;
}

/**
 * ------------------------------------------------------------------
 * dmdata ソケットを作成し、チケット付き WebSocket URL を返す。
 * API キーは Basic Authorization ヘッダでのみ送る。エラー
 * メッセージにキー、応答 body、チケット URL を決して含めない。
 * ------------------------------------------------------------------
 */
export async function requestDmdssSocketUrl(
  opts: DmdssSocketOptions,
): Promise<string> {
  const credential = Buffer.from(`${opts.apiKey}:`, 'utf8').toString('base64');
  const ctx: FetchContext = {
    fetchFn: opts.fetchFn ?? fetch,
    now: new Date(),
    credentials: {},
    userAgent: opts.userAgent ?? 'ATLAS/2.0 (disaster information aggregator)',
  };
  // ---------------------------------------------------------------
  // 共通取得ポリシーを通し、Authorization がクロスオリジン
  // リダイレクトで漏れないようにする。応答サイズにも上限を設ける。
  // ---------------------------------------------------------------
  let data: Uint8Array;
  try {
    const fetched = await fetchBytesWithPolicy(
      ctx,
      `${opts.apiBase ?? DMDSS_API_BASE}/socket`,
      {
        Authorization: `Basic ${credential}`,
        'Content-Type': 'application/json',
      },
      {
        method: 'POST',
        body: JSON.stringify(buildDmdssSocketRequest(opts.classifications)),
        timeoutMs: opts.timeoutMs ?? 20_000,
        maxBytes: 64 * 1024,
      },
    );
    data = fetched.data;
  } catch (err) {
    if (err instanceof SourceHttpError) {
      const wrapped = new Error(
        `dmdata のソケット作成要求が失敗しました（HTTP ${err.status}。APIキーと権限を確認してください）`,
      ) as Error & {status: number};
      wrapped.status = err.status;
      throw wrapped;
    }
    throw err;
  }
  let payload: Obj;
  try {
    payload = obj(JSON.parse(new TextDecoder().decode(data)));
  } catch {
    throw new SourceFormatError(
      'dmdata のソケット作成応答をJSONとして解釈できませんでした',
    );
  }
  if (payload.status !== 'ok') {
    throw new SourceFormatError(
      'dmdata がソケット作成要求を受け付けませんでした（APIキーの権限を確認してください）',
    );
  }
  const url = str(obj(payload.websocket).url);
  if (!url)
    throw new SourceFormatError(
      'dmdata のソケット作成応答に WebSocket URL がありません',
    );
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SourceFormatError(
      'dmdata のソケット作成応答の WebSocket URL が不正です',
    );
  }
  if (parsed.protocol !== 'wss:') {
    throw new SourceFormatError(
      'dmdata のソケット作成応答の WebSocket URL が不正です',
    );
  }
  return url;
}

/**
 * ------------------
 * data メッセージ body をテキストへ復元する（gzip+base64 / base64 対応）。
 * ------------------
 */
export function decodeDmdssBody(message: Obj): string {
  if (typeof message.body !== 'string') {
    throw new SourceFormatError(
      'dmdata のデータメッセージ本文がテキストではありません',
    );
  }
  const body = message.body;
  if (body.length > 8 * 1024 * 1024) {
    throw new SourceFormatError(
      'dmdata のデータメッセージ本文が大きすぎます（上限を超えたため破棄しました）',
    );
  }
  try {
    if (message.compression === 'gzip') {
      // ------------------
      // 展開後サイズに上限を設ける（展開爆弾対策）。
      // ------------------
      return gunzipSync(Buffer.from(body, 'base64'), {
        maxOutputLength: 16 * 1024 * 1024,
      }).toString('utf8');
    }
    if (message.encoding === 'base64') {
      const decoded = Buffer.from(body, 'base64');
      if (decoded.length > 16 * 1024 * 1024) {
        throw new SourceFormatError(
          'dmdata のデータメッセージ本文が大きすぎます（上限を超えたため破棄しました）',
        );
      }
      return decoded.toString('utf8');
    }
  } catch (err) {
    if (err instanceof SourceFormatError) throw err;
    throw new SourceFormatError(
      'dmdata のデータメッセージ本文を復号できませんでした',
    );
  }
  return body;
}

function cleanXmlText(inner: string): string {
  const cdata = inner.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  const text = cdata
    ? cdata[1]!.trim()
    : decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
  return capText(text, 2000);
}

function xmlFirstText(xml: string, tag: string): string | null {
  const m = xml.match(
    new RegExp(
      `<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`,
    ),
  );
  if (!m) return null;
  return cleanXmlText(m[1]!) || null;
}

function xmlAllTexts(xml: string, tag: string): string[] {
  const out: string[] = [];
  for (const m of [
    ...xml.matchAll(
      new RegExp(
        `<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`,
        'g',
      ),
    ),
  ].slice(0, 100)) {
    const text = cleanXmlText(m[1]!);
    if (text) out.push(text);
  }
  return out;
}

/**
 * ------------------
 * 震度表記（1..7、5-、5+等）をP2P震度コードへ変換する。
 * ------------------
 */
const INTENSITY_CODE: Record<string, number> = {
  '1': 10,
  '2': 20,
  '3': 30,
  '4': 40,
  '5-': 45,
  '5弱': 45,
  '5+': 50,
  '5強': 50,
  '6-': 55,
  '6弱': 55,
  '6+': 60,
  '6強': 60,
  '7': 70,
};

/*
 * ------------------
 * 観測点別震度1件。addrは末尾の「＊」を除いた正規化済み名称。
 * ------------------
 */
interface DmdssIntensityPoint {
  pref: string;
  addr: string;
  scale: number;
  isArea: boolean;
  /*
   * ------------------
   * 自治体震度計（電文の観測点名末尾に「＊」が付いていた）か。
   * ------------------
   */
  isMunicipal?: boolean;
}

/**
 * ------------------------------------------------------------------
 * 自治体震度計の観測点名には末尾に「＊」が付く（例: 京丹波町本庄＊）。
 * p2p経路と震度観測点マスタは＊無し表記のため、そのままでは
 * 座標索引に一致せず未特定になる。addrは＊（半角*が来た場合も）を
 * 除いて正規化し、自治体震度計であることはisMunicipalに残す。
 * 互換API・公開DTOは観測点の項目を明示的に写すためisMunicipalは
 * 外部へ出ず、外部挙動の変化はname／addrの正規化のみである。
 * ------------------------------------------------------------------
 */
function normalizeStationName(name: string): {
  addr: string;
  isMunicipal: boolean;
} {
  return {
    addr: name.replace(/[\s*＊]+$/, ''),
    isMunicipal: /[*＊][\s*＊]*$/.test(name),
  };
}

/**
 * ------------------------------------------------------------------
 * VXSE53等のIntensity/Observationから観測点別震度を抽出する。
 * 構造はPref＞Area＞City＞IntensityStationで、各階層にNameと
 * MaxInt（観測点はInt）を持つ。観測点があれば観測点単位、無ければ
 * 市区町村単位、それも無ければ区域単位（isArea）で拾う。
 * ------------------------------------------------------------------
 */
function parseIntensityPoints(xml: string): DmdssIntensityPoint[] {
  const block = (tag: string, src: string): string[] =>
    [
      ...src.matchAll(
        new RegExp(
          `<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`,
          'g',
        ),
      ),
    ].map(m => m[1]!);
  const observation = block('Observation', xml)[0];
  if (!observation) return [];
  const out: DmdssIntensityPoint[] = [];
  for (const prefBlock of block('Pref', observation)) {
    const pref = xmlFirstText(prefBlock, 'Name');
    if (!pref) continue;
    for (const areaBlock of block('Area', prefBlock)) {
      const areaName = xmlFirstText(areaBlock, 'Name');
      const cities = block('City', areaBlock);
      if (!cities.length) {
        const scale = INTENSITY_CODE[xmlFirstText(areaBlock, 'MaxInt') ?? ''];
        if (areaName && scale) {
          out.push({
            pref: capText(pref, 50),
            addr: capText(areaName, 100),
            scale,
            isArea: true,
          });
        }
        continue;
      }
      for (const cityBlock of cities) {
        const cityName = xmlFirstText(cityBlock, 'Name');
        const stations = block('IntensityStation', cityBlock);
        if (!stations.length) {
          const scale = INTENSITY_CODE[xmlFirstText(cityBlock, 'MaxInt') ?? ''];
          if (cityName && scale) {
            out.push({
              pref: capText(pref, 50),
              addr: capText(cityName, 100),
              scale,
              isArea: false,
            });
          }
          continue;
        }
        for (const stationBlock of stations) {
          const name = xmlFirstText(stationBlock, 'Name');
          const scale = INTENSITY_CODE[xmlFirstText(stationBlock, 'Int') ?? ''];
          if (name && scale) {
            const {addr, isMunicipal} = normalizeStationName(name);
            if (addr) {
              out.push({
                pref: capText(pref, 50),
                addr: capText(addr, 100),
                scale,
                isArea: false,
                ...(isMunicipal ? {isMunicipal: true} : {}),
              });
            }
          }
        }
      }
    }
  }
  return out.slice(0, 2000);
}

/**
 * ------------------
 * 津波コメント文から津波区分を判定する。
 * ------------------
 */
export function tsunamiStatusFromComment(
  comment: string | null,
): string | null {
  if (!comment) return null;
  if (comment.includes('大津波警報')) return 'warning';
  if (comment.includes('津波警報')) return 'warning';
  if (comment.includes('津波注意報')) return 'watch';
  if (comment.includes('心配はありません') || comment.includes('心配なし')) {
    return comment.includes('若干の海面変動') ? 'non-effective' : 'none';
  }
  if (comment.includes('若干の海面変動')) return 'non-effective';
  if (comment.includes('調査中')) return 'checking';
  return null;
}

const COORD_RE = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+)?\/$/;

/*
 * ------------------
 * EEW細分区域ごとの予想震度1件（互換APIのareaScales形）。
 * ------------------
 */
interface DmdssForecastArea {
  pref: string;
  name: string;
  /**
   * ------------------
   * 予想震度の下限（P2P震度コード）。
   * ------------------
   */
  scale: number;
  /**
   * ------------------
   * 予想震度の上限。99は「程度以上」、nullは上限不明。
   * ------------------
   */
  scaleTo: number | null;
  lgFrom: number | null;
  lgTo: number | null;
  /**
   * ------------------
   * 主要動の到達予想時刻（ISO）。既到達推測等で無い場合はnull。
   * ------------------
   */
  arrivalTime: string | null;
  /**
   * ------------------
   * この区域が警報対象か（Categoryの警報名で判定）。
   * ------------------
   */
  isWarn: boolean;
}

/*
 * ------------------
 * 震度表記（5-等）を表示用表記（5弱等）へ直す。
 * ------------------
 */
function intensityLabel(raw: string | null): string | null {
  if (!raw) return null;
  return raw
    .replace('5-', '5弱')
    .replace('5+', '5強')
    .replace('6-', '6弱')
    .replace('6+', '6強');
}

/**
 * ------------------------------------------------------------------
 * EEW電文（VXSE43/44/45）のIntensity/Forecastから細分区域ごとの
 * 予想震度を抽出する。構造はForecast＞Pref＞Areaで、各Areaが
 * ForecastInt（From=下限、To=上限またはover）とArrivalTime、
 * Category（警報/予報の別）を持つ。Forecast直下のForecastIntは
 * 全体の最大予想震度である。wolfxのWarnAreaは警報対象区域しか
 * 持たず予報級では空になるため、予想震度分布の正本はこの電文側
 * である。
 * ------------------------------------------------------------------
 */
function parseForecastAreas(xml: string): {
  areas: DmdssForecastArea[];
  maxFrom: string | null;
  maxTo: string | null;
} {
  const block = (tag: string, src: string): string[] =>
    [
      ...src.matchAll(
        new RegExp(
          `<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`,
          'g',
        ),
      ),
    ].map(m => m[1]!);
  const forecast = block('Forecast', xml)[0];
  if (!forecast) return {areas: [], maxFrom: null, maxTo: null};
  /* ------------------
     Forecast直下のForecastInt（最大予想震度）は最初のPrefより前に
     ある。Pref以降のForecastIntは区域ごとの値なので混ぜない。
     ------------------ */
  const prefStart = forecast.search(/<(?:[\w.-]+:)?Pref(?:\s[^>]*)?>/);
  const headPart = prefStart >= 0 ? forecast.slice(0, prefStart) : forecast;
  const maxIntBlock = block('ForecastInt', headPart)[0] ?? '';
  const areas: DmdssForecastArea[] = [];
  for (const prefBlock of block('Pref', forecast)) {
    const pref = xmlFirstText(prefBlock, 'Name');
    if (!pref) continue;
    for (const areaBlock of block('Area', prefBlock)) {
      const name = xmlFirstText(areaBlock, 'Name');
      const intBlock = block('ForecastInt', areaBlock)[0] ?? '';
      const from = xmlFirstText(intBlock, 'From');
      const to = xmlFirstText(intBlock, 'To');
      const scale = from ? INTENSITY_CODE[from] : undefined;
      if (!name || !scale) continue;
      const lgBlock = block('ForecastLgInt', areaBlock)[0] ?? '';
      const lgFrom = num(xmlFirstText(lgBlock, 'From'));
      const lgTo = num(xmlFirstText(lgBlock, 'To'));
      const arrivalRaw = xmlFirstText(areaBlock, 'ArrivalTime');
      const arrivalDate = arrivalRaw ? new Date(arrivalRaw) : null;
      const category = block('Category', areaBlock)[0] ?? '';
      areas.push({
        pref: capText(pref, 50),
        name: capText(name, 100),
        scale,
        scaleTo: to === 'over' ? 99 : to ? (INTENSITY_CODE[to] ?? null) : null,
        lgFrom: lgFrom !== null && lgFrom >= 1 && lgFrom <= 4 ? lgFrom : null,
        lgTo: lgTo !== null && lgTo >= 1 && lgTo <= 4 ? lgTo : null,
        arrivalTime:
          arrivalDate && !Number.isNaN(arrivalDate.getTime())
            ? arrivalDate.toISOString()
            : null,
        isWarn: (xmlFirstText(category, 'Name') ?? '').includes('警報'),
      });
    }
  }
  return {
    areas: areas.slice(0, 500),
    maxFrom: xmlFirstText(maxIntBlock, 'From'),
    maxTo: xmlFirstText(maxIntBlock, 'To'),
  };
}

interface TelegramFields {
  title: string | null;
  headline: string | null;
  magnitude: number | null;
  /**
   * ------------------
   * type 属性からのマグニチュード尺度（Mj、Mw、...）。
   * ------------------
   */
  magnitudeType: string | null;
  /**
   * ------------------
   * 存在する場合の Head InfoType（発表/訂正/遅延/取消）。
   * ------------------
   */
  infoType: string | null;
  latitude: number | null;
  longitude: number | null;
  depthKm: number | null;
  region: string | null;
  originTime: string | null;
  maxIntensity: string | null;
  tsunamiComment: string | null;
  /**
   * ------------------
   * 観測点別震度（VXSE53のIntensity/Observation由来）。
   * ------------------
   */
  intensityPoints: DmdssIntensityPoint[];
  /* ------------------
     Head部のEventID/Serial/ReportDateTime/TargetDateTime。
     dmdataのhead（type/author/time等）にはEventID・Serialが無く、
     系列同一性と報番号はXML Head側にしかない。実測（2026-12-14
     岩手県沿岸北部EEW）ではhead由来のeventId/serialが全件nullで、
     報ごとに別行・別系列になっていた。
     ------------------ */
  eventId: string | null;
  serial: number | null;
  reportDateTime: string | null;
  targetDateTime: string | null;
  /**
   * ------------------
   * EEW細分区域ごとの予想震度（Intensity/Forecast由来）。
   * ------------------
   */
  forecastAreas: DmdssForecastArea[];
  /**
   * ------------------
   * 最大予想震度の下限表記（Forecast直下のForecastInt/From）。
   * ------------------
   */
  forecastMaxFrom: string | null;
}

/**
 * ------------------------------------------------------------------
 * JMA XML 電文から見出しフィールド（マグニチュード／震源／
 * 発生時刻／最大震度／津波コメント）と、Head部の系列同一性
 * （EventID/Serial/発表・対象時刻）、EEWの予想震度分布を
 * 抽出する。津波ゾーン／火山の構造化抽出は利用者がないため
 * 行わない。
 * ------------------------------------------------------------------
 */
function parseTelegramXml(xml: string): TelegramFields {
  // ------------------------------------------------------------------
  // Magnitude / Coordinate / OriginTime。最後の出現を優先する。
  // ------------------------------------------------------------------
  const magnitudes = xmlAllTexts(xml, 'Magnitude');
  const magnitudeTypes = [
    ...xml.matchAll(/<(?:[\w.-]+:)?Magnitude\s[^>]*\btype="([^"]+)"/g),
  ].map(m => m[1]!);
  const coordinates = xmlAllTexts(xml, 'Coordinate');
  const originTimes = xmlAllTexts(xml, 'OriginTime');
  let latitude: number | null = null;
  let longitude: number | null = null;
  let depthKm: number | null = null;
  const coord = coordinates.length
    ? COORD_RE.exec(coordinates[coordinates.length - 1]!)
    : null;
  if (coord) {
    latitude = latitudeOrNull(Number(coord[1]));
    longitude = longitudeOrNull(Number(coord[2]));
    if (latitude === null || longitude === null) {
      latitude = null;
      longitude = null;
    }
    if (coord[3]) {
      depthKm = depthOrNull(Math.abs(Number(coord[3])) / 1000);
    }
  }
  const hypo = xml.match(
    /<(?:[\w.-]+:)?Hypocenter(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?Hypocenter>/,
  );
  const headlineBlock = xml.match(
    /<(?:[\w.-]+:)?Headline(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?Headline>/,
  );
  const originRaw = originTimes.length
    ? originTimes[originTimes.length - 1]!
    : null;
  const originDate = originRaw ? new Date(originRaw) : null;
  const capOrNull = (v: string | null, max: number): string | null =>
    v ? capText(v, max) : null;
  const isoOrNullText = (v: string | null): string | null => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  const forecast = parseForecastAreas(xml);
  const serialRaw = xmlFirstText(xml, 'Serial');
  const serialNum = serialRaw ? Number(serialRaw) : NaN;
  return {
    title: capOrNull(xmlFirstText(xml, 'Title'), 300),
    headline: capOrNull(
      headlineBlock ? xmlFirstText(headlineBlock[1]!, 'Text') : null,
      1000,
    ),
    magnitude: magnitudes.length
      ? magnitudeOrNull(num(magnitudes[magnitudes.length - 1]))
      : null,
    magnitudeType: magnitudeTypes.length
      ? capText(magnitudeTypes[magnitudeTypes.length - 1]!, 20)
      : null,
    infoType: capOrNull(xmlFirstText(xml, 'InfoType'), 50),
    latitude,
    longitude,
    depthKm,
    region: capOrNull(hypo ? xmlFirstText(hypo[1]!, 'Name') : null, 200),
    originTime:
      originDate && !Number.isNaN(originDate.getTime())
        ? originDate.toISOString()
        : null,
    /* ------------------
       最大震度は観測（MaxInt）を優先し、EEW電文では最大予想震度
       （ForecastInt/From）を使う。EEW電文にMaxIntは無いため、
       従来はmaxIntensityが常にnullだった。
       ------------------ */
    maxIntensity: intensityLabel(
      capOrNull(xmlFirstText(xml, 'MaxInt'), 20) ?? forecast.maxFrom,
    ),
    tsunamiComment: capOrNull(
      // ------------------
      // 「津波」の語を含む最初の文ではなく、区分が判明する
      // 文を優先する。見出し文だけを拾うと、予報発表済みでも
      // 区分不明のまま「調査中」表示になっていた。
      // ------------------
      xmlAllTexts(xml, 'Text').find(
        t =>
          t.includes('津波') &&
          /大津波警報|津波警報|津波注意報|津波予報|若干の海面変動|心配はありません|心配なし|調査中/.test(
            t,
          ),
      ) ??
        xmlAllTexts(xml, 'Text').find(t => t.includes('津波')) ??
        null,
      500,
    ),
    intensityPoints: parseIntensityPoints(xml),
    eventId: capOrNull(xmlFirstText(xml, 'EventID'), 128),
    serial: Number.isInteger(serialNum) && serialNum >= 0 ? serialNum : null,
    reportDateTime: isoOrNullText(xmlFirstText(xml, 'ReportDateTime')),
    targetDateTime: isoOrNullText(xmlFirstText(xml, 'TargetDateTime')),
    forecastAreas: forecast.areas,
    forecastMaxFrom: forecast.maxFrom,
  };
}

/**
 * ------------------------------------------------------------------
 * 同じ報告の別変種と重複する電文コード（jma-xml経路の
 * JMA_DUPLICATE_CODES と同じ集合・同じ理由）。VPWW53（集約版）に
 * 対し54はH27版、55-61はR06現象別分割版、VPWP50/VPWS50は時系列／
 * 集約定時通報の再掲、VPFJ51/VPCJ51は解説情報の変種である。
 * イベント化すると警報が増殖するため電文ごと落とす。
 * ------------------------------------------------------------------
 */
const DMDSS_DUPLICATE_CODES = new Set([
  'VPWW54',
  'VPWW55',
  'VPWW56',
  'VPWW57',
  'VPWW58',
  'VPWW59',
  'VPWW60',
  'VPWW61',
  'VPWP50',
  'VPWS50',
  'VPFJ51',
  'VPCJ51',
]);

/**
 * ------------------------------------------------------------------
 * 電文コード（head.type）接頭辞による種別判定。コードで一意に
 * 決まるものだけを列挙し、曖昧なものは標題判定へ回す。
 * ------------------------------------------------------------------
 */
const KIND_BY_CODE_PREFIX: readonly [string, Kind][] = [
  // ------------------
  // 津波警報・注意報・予報・観測情報
  // ------------------
  ['VTSE', 'tsunami'],
  // ------------------
  // 南海トラフ臨時情報・後発地震注意情報
  // ------------------
  ['VYSE', 'quake-advisory'],
  // ------------------
  // 噴火警報・降灰予報等
  // ------------------
  ['VFVO', 'volcano'],
  // ------------------
  // 噴火速報
  // ------------------
  ['VFSV', 'volcano'],
  // ------------------
  // 気象特別警報・警報・注意報
  // ------------------
  ['VPWW', 'warning'],
  // ------------------
  // 竜巻注意情報
  // ------------------
  ['VPHW', 'tornado'],
  // ------------------
  // 土砂災害警戒情報
  // ------------------
  ['VXWW', 'sediment'],
  // ------------------
  // 記録的短時間大雨情報
  // ------------------
  ['VXKO', 'record-rain'],
  // ------------------
  // 熱中症警戒アラート
  // ------------------
  ['VPFT', 'heat'],
  // ------------------
  // 台風解析・予報情報
  // ------------------
  ['VPTI', 'typhoon'],
  // ------------------
  // 府県天気予報
  // ------------------
  ['VPFD', 'forecast'],
  // ------------------
  // 週間天気予報
  // ------------------
  ['VPFW', 'forecast'],
  // ------------------
  // 府県天気概況
  // ------------------
  ['VPFG', 'forecast'],
  // ------------------
  // 全般気象情報
  // ------------------
  ['VPFJ', 'weather-info'],
  // ------------------
  // 府県気象情報
  // ------------------
  ['VPCJ', 'weather-info'],
  // ------------------
  // 全般海上警報
  // ------------------
  ['VPMW', 'marine-warning'],
  // ------------------
  // 全般海上予報
  // ------------------
  ['VPMC', 'marine-forecast'],
];

/**
 * ------------------------------------------------------------------
 * 標題による種別判定（jma-xml経路の classifyJmaTitle と同じ語彙・
 * 同じ優先順位に、熱中症を加えたもの）。噴火警報は「警報」を含む
 * ため火山を警報より先に、土砂災害警戒は警戒系より先に判定する。
 * ------------------------------------------------------------------
 */
const KIND_BY_TITLE: readonly [string, Kind][] = [
  ['緊急地震速報', 'eew'],
  ['津波', 'tsunami'],
  ['竜巻', 'tornado'],
  ['記録的短時間大雨', 'record-rain'],
  ['線状降水帯', 'linear-rain'],
  ['土砂災害警戒', 'sediment'],
  ['洪水', 'flood'],
  ['噴火', 'volcano'],
  ['火山', 'volcano'],
  ['降灰', 'volcano'],
  ['台風', 'typhoon'],
  ['海上警報', 'marine-warning'],
  ['海上予報', 'marine-forecast'],
  ['早期注意情報', 'outlook'],
  ['警報級の可能性', 'outlook'],
  ['早期天候情報', 'outlook'],
  ['季節予報', 'outlook'],
  ['か月予報', 'outlook'],
  ['暖候期予報', 'outlook'],
  ['寒候期予報', 'outlook'],
  ['2週間気温予報', 'outlook'],
  ['２週間気温予報', 'outlook'],
  ['天気予報', 'forecast'],
  ['天気概況', 'forecast'],
  ['気象情報', 'weather-info'],
  ['気象解説情報', 'weather-info'],
  ['熱中症', 'heat'],
  ['潮位', 'tide-info'],
  ['南海トラフ', 'quake-advisory'],
  ['後発地震注意情報', 'quake-advisory'],
  ['地震活動の見通し', 'quake-advisory'],
  ['地震に関する情報', 'quake-advisory'],
  ['警報', 'warning'],
  ['注意報', 'warning'],
  ['震源・震度', 'quake'],
  ['震度速報', 'quake'],
  ['震源に関する情報', 'quake'],
  ['地震回数', 'quake'],
  ['地震', 'quake'],
  ['震度', 'quake'],
];

/**
 * ------------------------------------------------------------------
 * 配信区分・電文コード・標題からイベント種別を決める。判定でき
 * ない電文は null を返して落とす。従来は未知電文をEEWとして
 * 配信しており、気象・火山区分を購読した瞬間に全電文が緊急地震
 * 速報として誤配信される状態だった。種別を推測して誤配信する
 * より、落として気づける形にする。
 * ------------------------------------------------------------------
 */
function dmdssKind(
  classification: string,
  headType: string,
  title: string | null,
): Kind | null {
  if (DMDSS_DUPLICATE_CODES.has(headType)) return null;
  // ------------------
  // VXSE43（警報）/44（予報）/45（地震動予報）はEEW電文。
  // ------------------
  if (['VXSE43', 'VXSE44', 'VXSE45'].includes(headType)) return 'eew';
  for (const [prefix, kind] of KIND_BY_CODE_PREFIX) {
    if (headType.startsWith(prefix)) return kind;
  }
  if (headType.startsWith('VXSE')) return 'quake';
  // ------------------
  // EEW区分の電文はEEWとして扱う（区分自体が種別を保証する）。
  // ------------------
  if (classification === 'eew.forecast' || classification === 'eew.warning') {
    return 'eew';
  }
  if (title) {
    for (const [needle, kind] of KIND_BY_TITLE)
      if (title.includes(needle)) return kind;
  }
  /* ------------------
     区分自体が種別族を保証するものだけフォールバックする。
     telegram.earthquake は地震・津波・臨時情報が混在するため
     推測せず、判定できない電文は落とす。
     ------------------ */
  if (classification === 'telegram.volcano') return 'volcano';
  if (classification === 'telegram.weather') return 'warning';
  if (classification === 'telegram.scheduled') return 'forecast';
  return null;
}

const DMDSS_KIND_TITLES: Partial<Record<Kind, string>> = {
  quake: '地震情報',
  tsunami: '津波情報',
  eew: '緊急地震速報',
  volcano: '火山情報',
  warning: '気象警報・注意報',
  'weather-info': '気象情報',
  forecast: '天気予報',
  outlook: '早期注意情報',
  'marine-warning': '海上警報',
  'marine-forecast': '海上予報',
  sediment: '土砂災害警戒情報',
  flood: '洪水情報',
  tornado: '竜巻注意情報',
  'record-rain': '記録的短時間大雨情報',
  'linear-rain': '線状降水帯情報',
  typhoon: '台風情報',
  heat: '熱中症警戒アラート',
  'quake-advisory': '地震に関する情報',
  'tide-info': '潮位情報',
};

/**
 * ------------------------------------------------------------------
 * 現在状態を表す集合型種別（jma-xml経路の JMA_SET_KINDS と同じ）。
 * 系列（電文コード＋発表官署＋地域）ごとに安定したexternalIdを
 * 使い、再発行で同じ行を更新する。単発型は電文ごとに別行とする。
 * ------------------------------------------------------------------
 */
const DMDSS_SET_KINDS = new Set<Kind>([
  'warning',
  'forecast',
  'outlook',
  'marine-warning',
  'marine-forecast',
  'weather-info',
  'sediment',
  'flood',
]);

/**
 * ------------------------------------------------------------------
 * 見出しの【...】接頭辞（無ければ標題）から地域を取り出す。
 * jma-xml経路の jmaRegion と同じ規則にし、経路横断の同一電文
 * 照合（incident.ts）が地域の一致で効くようにする。降灰予報の
 * 「火山名　桜島　降灰予報（定時）」形式は火山名が地域である。
 * ------------------------------------------------------------------
 */
function dmdssRegion(
  headline: string | null,
  title: string | null,
): string | null {
  const bracket = headline?.match(/^【([^】]+)】/)?.[1] ?? null;
  // ------------------
  // 地域抽出はjma-xml経路と共有する。発表官署名は地域にしない
  // （経路で地域が食い違い同一電文が合流できなくなっていた）。
  // ------------------
  return telegramRegionFromHeadline(bracket ?? title);
}

/**
 * ------------------------------------------------------------------
 * 新規区分（火山・気象・定時）の深刻度と全解除状態。jma-xml経路の
 * jmaSeverity／全解除判定と同じ規則にし、同一電文が経路で違う
 * 深刻度にならないようにする。対象外の種別は undefined を返し、
 * core の inferSeverity に任せる。
 * ------------------------------------------------------------------
 */
function dmdssSeverityState(
  kind: Kind,
  title: string | null,
  headline: string | null,
): {severity: EventInput['severity']; state: EventInput['state']} {
  const body = (headline ?? '').replace(/^【[^】]+】/, '');
  const text = `${title ?? ''} ${body}`;
  const allClear =
    /^(注意報|警報|警報・注意報|特別警報・警報・注意報|土砂災害警戒情報|竜巻注意情報|噴火警報)を解除|調査終了/.test(
      body,
    );
  const state: EventInput['state'] =
    allClear &&
    (kind === 'warning' ||
      kind === 'marine-warning' ||
      kind === 'sediment' ||
      kind === 'flood' ||
      kind === 'tornado' ||
      kind === 'volcano' ||
      kind === 'quake-advisory')
      ? 'resolved'
      : undefined;
  switch (kind) {
    case 'warning':
      if (body.includes('特別警報') && !body.includes('解除')) {
        return {severity: 'critical', state};
      }
      return {
        severity: /警報/.test(body) && !/警報級/.test(body) ? 'medium' : 'low',
        state,
      };
    case 'marine-warning':
      return {severity: /警報/.test(body) ? 'medium' : 'low', state};
    case 'sediment':
      return {
        severity:
          body.includes('解除') && !body.includes('警戒中') ? 'low' : 'high',
        state,
      };
    case 'record-rain':
    case 'linear-rain':
      return {severity: 'high', state};
    case 'flood':
      // ------------------
      // 洪水予報の段階（氾濫発生＞氾濫危険＞氾濫警戒＞氾濫注意）。
      // ------------------
      return {
        severity: text.includes('氾濫発生')
          ? 'critical'
          : /氾濫危険|警報|危険/.test(text)
            ? 'high'
            : text.includes('氾濫警戒')
              ? 'medium'
              : 'low',
        state,
      };
    case 'volcano':
      return {
        severity: body.includes('解除')
          ? 'low'
          : /噴火警報|噴火速報/.test(text)
            ? 'high'
            : 'medium',
        state,
      };
    case 'heat':
      return {
        severity: text.includes('特別警戒') ? 'medium' : 'low',
        state,
      };
    case 'typhoon':
      return {severity: text.includes('暴風') ? 'high' : 'medium', state};
    case 'quake-advisory':
      return {
        severity: text.includes('調査終了')
          ? 'low'
          : text.includes('南海トラフ') || text.includes('後発地震注意情報')
            ? 'high'
            : 'low',
        state,
      };
    case 'outlook':
      return {severity: title?.includes('警報級') ? 'low' : 'info', state};
    case 'forecast':
    case 'marine-forecast':
    case 'weather-info':
      return {severity: 'info', state};
    case 'tide-info':
      return {severity: 'low', state};
    default:
      return {severity: undefined, state};
  }
}

/**
 * ------------------
 * dmdata data メッセージ1件をイベントへ変換する。非 data メッセージは null。
 * ------------------
 */
export function dmdssDataMessageToEvent(message: unknown): EventInput | null {
  const msg = obj(message);
  // ------------------------------------------------------------------
  // 電文は data メッセージのみ（start / ping / error はトランスポート）。
  // head/body が存在する場合、従来どおり type の欠落を許容する。
  // ------------------------------------------------------------------
  if (msg.type !== undefined && msg.type !== null && msg.type !== 'data')
    return null;
  if (!('head' in msg) && !('body' in msg)) return null;
  const head = obj(msg.head);
  const classification = capText(str(msg.classification) ?? '', 64);
  const headType = capText(str(head.type) ?? '', 64);
  const bodyText = decodeDmdssBody(msg);
  const trimmed = bodyText.trimStart();
  let fields: TelegramFields = {
    title: null,
    headline: null,
    magnitude: null,
    magnitudeType: null,
    infoType: null,
    latitude: null,
    longitude: null,
    depthKm: null,
    region: null,
    originTime: null,
    maxIntensity: null,
    tsunamiComment: null,
    intensityPoints: [],
    eventId: null,
    serial: null,
    reportDateTime: null,
    targetDateTime: null,
    forecastAreas: [],
    forecastMaxFrom: null,
  };
  if (trimmed.startsWith('<')) {
    fields = parseTelegramXml(bodyText);
  } else if (trimmed.startsWith('{')) {
    try {
      const doc = obj(JSON.parse(bodyText));
      fields.title = str(doc.title) ?? str(doc.Title);
      fields.headline = str(doc.headline);
    } catch {
      // ------------------
      // 非 JSON body。空フィールドを保ち、head metadata はなお適用する。
      // ------------------
    }
  }
  const kind = dmdssKind(classification, headType, fields.title);
  // ------------------
  // 種別判定できない電文・重複変種コードは落とす（誤配信防止）。
  // ------------------
  if (!kind) return null;
  const author = str(head.author) ? capText(str(head.author)!, 100) : null;
  const headlineText =
    fields.headline ??
    (str(head.headline) ? capText(str(head.headline)!, 1000) : null);
  /* ------------------
     地域は震源名を正とし、無ければ見出し【...】から取り出す
     （気象・火山・定時電文）。jma-xml経路と同じ規則のため、
     同一電文の経路横断照合が地域一致で効く。
     ------------------ */
  const region = fields.region ?? dmdssRegion(headlineText, fields.title);
  // ------------------
  // 震源要素更新など、座標要素が読めない電文でも見出しに
  // 「北緯43度41.3分 東経146度58.7分 深さ52km」と明記される。
  // 座標が無いと本報と同一現象照合できず、震源マーカーも
  // 出ないため、見出しから補う。
  // ------------------
  if (
    (kind === 'quake' || kind === 'eew' || kind === 'tsunami') &&
    fields.latitude === null &&
    headlineText
  ) {
    const hypoText = headlineText.match(
      /(北緯|南緯)(\d+)度([\d.]+)分\s*(東経|西経)(\d+)度([\d.]+)分(?:\s*深さ\s*約?(\d+(?:\.\d+)?)km)?/,
    );
    if (hypoText) {
      const lat =
        (Number(hypoText[2]) + Number(hypoText[3]) / 60) *
        (hypoText[1] === '南緯' ? -1 : 1);
      const lon =
        (Number(hypoText[5]) + Number(hypoText[6]) / 60) *
        (hypoText[4] === '西経' ? -1 : 1);
      fields.latitude = latitudeOrNull(lat);
      fields.longitude = longitudeOrNull(lon);
      if (fields.depthKm === null && hypoText[7]) {
        fields.depthKm = depthOrNull(Number(hypoText[7]));
      }
    }
  }
  const rawMessageId =
    str(msg.id) ?? (num(msg.id) !== null ? String(num(msg.id)) : null);
  const messageId = rawMessageId ? capText(rawMessageId, 128) : null;
  /* ------------------
     系列同一性と報番号はXML Head側を正とし、dmdata head側は
     フォールバックに留める（実電文のheadには無い）。
     ------------------ */
  const serial =
    fields.serial ??
    (typeof head.serial === 'number' && Number.isFinite(head.serial)
      ? head.serial
      : typeof head.serial === 'string' && Number.isInteger(Number(head.serial))
        ? Number(head.serial)
        : null);
  const eventId =
    fields.eventId ??
    (str(head.eventId) ? capText(str(head.eventId)!, 128) : null);
  const headTime = isoOrNull(str(head.time));
  /* ------------------
     発表時刻はReportDateTime（秒まで）を正とする。dmdata
     head.timeは分単位に丸められており（実測: 全報16:54:00Z）、
     報の新旧判定には使えない。
     ------------------ */
  const announcedAt = fields.reportDateTime ?? headTime;
  const isFinal = bodyText.includes('最終報');
  const isCancel = fields.infoType === '取消';
  const isWarn =
    kind === 'eew' &&
    (fields.forecastAreas.some(a => a.isWarn) ||
      (fields.title ?? '').includes('警報'));
  /* ------------------
     EEWと地震情報（VXSE51/52/53）はEventIDで系列を束ね、
     報・段階ごとに別行を作らない。同一EventIDの続報は同じ行の
     更新として配信され、利用側は1投稿の編集追従になる。従来は
     電文ごとのメッセージidがexternalIdで、VXSE44/45ペアが
     別系列として2投稿されていた（2026-12-14実測）。
     ------------------ */
  const seriesExternalId =
    eventId && kind === 'eew'
      ? `dmdss-eew-${eventId}`
      : eventId &&
          kind === 'quake' &&
          // ------------------
          // VXSE61（震源要素更新）も同じEventIDの系列として
          // 本報の行を更新する。別行にすると震度点・最大震度・
          // 津波区分を持たない空のカードが並行投稿されていた。
          // ------------------
          ['VXSE51', 'VXSE52', 'VXSE53', 'VXSE61'].includes(headType)
        ? `dmdss-quake-${eventId}`
        : /* ------------------
             集合型種別（警報・予報・気象情報等）は電文コード＋
             発表官署＋地域で系列を束ね、再発行ごとに別行を
             作らない（jma-xml経路のコード＋地域系列に対応）。
             ------------------ */
          DMDSS_SET_KINDS.has(kind) && headType && (author || region)
          ? `dmdss-${headType}-${author ?? ''}-${region ?? ''}`
          : null;
  const {severity, state} = dmdssSeverityState(
    kind,
    fields.title,
    headlineText,
  );
  /* ------------------
     津波新旧電文（VTSE41/42・VTSE51/53）は並行配信されるため、
     同一発表（EventID＋報番号＋発表時刻）が両形式で届く。
     externalId は現行コードへ寄せた正規形で組み立て、新旧が
     同じ行へ入るようにする。発表時刻が読めない電文は従来の
     フォールバックのままにする。
     ------------------ */
  const isTsunamiPair =
    kind === 'tsunami' &&
    ['VTSE41', 'VTSE42', 'VTSE51', 'VTSE53'].includes(headType);
  const tsunamiIdentity =
    isTsunamiPair && trimmed.startsWith('<')
      ? parseTsunamiAnnouncementIdentity(bodyText)
      : null;
  const tsunamiEventId = eventId ?? tsunamiIdentity?.eventId ?? null;
  const tsunamiSerial = serial ?? tsunamiIdentity?.serial ?? null;
  const tsunamiExternalId =
    isTsunamiPair && tsunamiEventId && tsunamiIdentity?.reportDateTime
      ? `dmdss-${canonicalTsunamiTelegramCode(headType)}-${tsunamiEventId}` +
        `${tsunamiSerial !== null ? `-${tsunamiSerial}` : ''}` +
        `-${tsunamiIdentity.reportDateTime}`
      : null;
  // ------------------
  // 新電文処理済みの発表に対する現行電文は劣化コピーとして捨てる。
  // ------------------
  if (
    tsunamiExternalId &&
    isSupersededTsunamiTelegram(tsunamiExternalId, headType)
  ) {
    return null;
  }
  const tsunamiDetail =
    isTsunamiPair && trimmed.startsWith('<')
      ? parseTsunamiDetail(bodyText)
      : null;
  const externalId =
    seriesExternalId ??
    tsunamiExternalId ??
    (messageId
      ? `dmdss-${messageId}`
      : `dmdss-${headType || 'telegram'}-${eventId ?? ''}` +
        `${serial !== null ? `-${serial}` : ''}-${headTime ?? ''}`);
  const warnPrefs = [
    ...new Set(fields.forecastAreas.filter(a => a.isWarn).map(a => a.pref)),
  ];
  return {
    sourceId: 'dmdss',
    externalId,
    kind,
    /* ------------------
       EEWの標題は警報/予報で正規化する。VXSE44（予報）と
       VXSE45（地震動予報）が同一行を交互に更新しても標題が
       揺れないようにするためである。
       ------------------ */
    title:
      kind === 'eew'
        ? isWarn
          ? '緊急地震速報（警報）'
          : '緊急地震速報（予報）'
        : capText(
            // ------------------------------------------------------
            // 津波新旧電文の管理部 Title（…a / …b）は接尾辞なしへ
            // 寄せ、同一発表で標題が揺れて更新通知にならないように
            // する（EEWの標題正規化と同じ理由）。
            // ------------------------------------------------------
            (isTsunamiPair
              ? normalizeTsunamiTelegramTitle(fields.title)
              : fields.title) ??
              str(head.headline) ??
              DMDSS_KIND_TITLES[kind] ??
              '防災情報',
            300,
          ),
    body: headlineText,
    region,
    severity,
    state,
    magnitude: fields.magnitude,
    depthKm: fields.depthKm,
    latitude: fields.latitude,
    longitude: fields.longitude,
    /* ------------------
       発生時刻はOriginTime、無ければTargetDateTime（震度速報
       VXSE51はOriginTimeを持たず、TargetDateTimeが発生時刻）。
       従来は発表時刻に落ち、p2pの発生時刻と2分ずれて同一地震と
       照合できなかった。
       ------------------ */
    /* ------------------
       気象・火山・定時電文のTargetDateTimeは予報の対象時刻
       （未来もありうる）で発生時刻ではないため、発表時刻を使う。
       ------------------ */
    occurredAt:
      kind === 'quake' || kind === 'eew' || kind === 'tsunami'
        ? (fields.originTime ?? fields.targetDateTime ?? headTime)
        : (announcedAt ?? headTime),
    metadata: {
      classification: classification || null,
      headType: headType || null,
      // ------------------------------------------------------
      // 経路横断の同一電文照合（incident.ts）用。jma-xml経路の
      // metadata.code / author と同じ意味・同じ値にする。
      // ------------------------------------------------------
      code: headType || null,
      author,
      serial,
      eventId,
      maxIntensity: fields.maxIntensity,
      // ------------------
      // 互換API・分布図が使う正本形（p2pと共通）。
      // ------------------
      maxScale: fields.maxIntensity
        ? (INTENSITY_CODE[fields.maxIntensity] ?? null)
        : null,
      ...(kind === 'eew'
        ? {
            isFinal,
            isCancel,
            isWarn,
            estScale: fields.forecastMaxFrom
              ? (INTENSITY_CODE[fields.forecastMaxFrom] ?? null)
              : null,
            warnAreas: warnPrefs,
            announcedAt,
            ...(fields.forecastAreas.length
              ? {
                  areaScales: fields.forecastAreas.map(a => ({
                    pref: a.pref,
                    name: a.name,
                    scale: a.scale,
                    scaleTo: a.scaleTo,
                    lgFrom: a.lgFrom,
                    lgTo: a.lgTo,
                  })),
                  areaArrivals: fields.forecastAreas
                    .filter(a => a.arrivalTime !== null)
                    .map(a => ({pref: a.pref, arrivalTime: a.arrivalTime})),
                }
              : {}),
          }
        : {}),
      ...(fields.intensityPoints.length
        ? {intensityPoints: fields.intensityPoints}
        : {}),
      tsunamiStatus: tsunamiStatusFromComment(fields.tsunamiComment),
      // ------------------------------------------------------
      // 予報区ごとの警報レベル・予想高さ・到達時刻と、新電文の
      // 市町村名・補足説明（互換DTOの areas / grade へ直結）。
      // ------------------------------------------------------
      ...(tsunamiDetail?.areas.length
        ? {
            areas: tsunamiDetail.areas,
            ...(tsunamiDetail.grade ? {grade: tsunamiDetail.grade} : {}),
            cancelled: tsunamiDetail.cancelled,
          }
        : {}),
      issueType:
        headType === 'VXSE53'
          ? 'DetailScale'
          : headType === 'VXSE51'
            ? 'ScalePrompt'
            : headType === 'VXSE52'
              ? 'Destination'
              : null,
      tsunamiComment: fields.tsunamiComment,
      magType: fields.magnitudeType,
      infoType: fields.infoType,
      // -----------------------------------------------------
      // JMA 電文の値は暫定値。電文テキスト中の明示的な最終報
      // のみが最終報告を示す。
      // -----------------------------------------------------
      reviewStatus:
        kind === 'quake' || kind === 'eew' || kind === 'tsunami'
          ? isFinal
            ? 'final'
            : 'preliminary'
          : null,
      sourceUpdatedAt: announcedAt,
    },
  };
}

/**
 * ------------------
 * 生 dmdata WS メッセージ1件（またはその JSON 配列）をイベントへ解析する。
 * ------------------
 */
export function parseDmdssMessage(raw: string): EventInput[] {
  const data = parseJson(raw);
  const messages = Array.isArray(data) ? data.slice(0, 100) : [data];
  const out: EventInput[] = [];
  for (const message of messages) {
    const event = dmdssDataMessageToEvent(message);
    if (event) out.push(event);
  }
  return out;
}
