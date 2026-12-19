import type {EventInput} from '@atlas-earth-signal/earth-signal-core';
import {fetchText, parseJson, SourceFormatError} from './adapter.ts';
import type {RawPayload, SourceAdapter} from './adapter.ts';
import {
  arr,
  capText,
  decodeHtmlEntities,
  jstIsoOrNull,
  mapLimitSettled,
  obj,
  PREFECTURE_NAMES,
  safeErrorText,
} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 通信障害アダプタ（Docomo / SoftBank / Rakuten）。1事業者の
 * 失敗はそのスコープだけを除外し、全滅時のみ失敗する。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * telecom-outage: ドコモ／ソフトバンク／楽天モバイル
 * ------------------
 */

// ----------------------------------------------------------------
// ステータスアイコンファイル -> ラベル。ページ凡例由来
// （2026-12-12 に実確認。確認時点では全行が img_good / 正常だった）。
// ----------------------------------------------------------------
const DOCOMO_STATUS_LABELS: Record<string, string> = {
  'img_good.png': '正常',
  'img_nogood_2.png': 'ご利用しづらい状況（端末操作等により改善する場合あり）',
  'img_nogood_1.png': 'ご利用しづらい状況',
  'img_bad.png': 'ご利用いただけない状況',
};

const TELECOM_CARRIERS = {
  docomo: 'NTTドコモ',
  softbank: 'ソフトバンク',
  rakuten: '楽天モバイル',
} as const;
type TelecomCarrier = keyof typeof TELECOM_CARRIERS;

/* ---------------------------------------------------------------
   ソフトバンクの一覧ページは JS 描画で、静的 HTML に詳細リンクは
   含まれない（2026-12-12 に実機で確認: 200 だがリンク
   0件）。ページ自身が呼ぶ公式 JSON（CreateJson、category=mobile /
   sub_category=important / language=ja-JP）をそのまま使う。
   language が ja-JP でないと data が空／null になる点に注意。
   --------------------------------------------------------------- */
const SOFTBANK_LIST_URL =
  'https://www.softbank.jp/scsystem/api/CreateJson/' +
  '?category=mobile&sub_category=important&language=ja-JP';
const RAKUTEN_LIST_URLS = [
  'https://network.mobile.rakuten.co.jp/information/failure/',
  'https://network.mobile.rakuten.co.jp/information/failure/index2.html',
  'https://network.mobile.rakuten.co.jp/information/failure/index3.html',
];

function parseDocomoTelecom(raw: string): EventInput[] {
  if (!raw.includes('携帯電話サービスの通信状況')) {
    throw new SourceFormatError(
      'NTTドコモの通信状況ページの形式を認識できませんでした',
    );
  }
  const rows = [
    ...raw.matchAll(
      /<tr class="table-common__tr"><th[^>]*>([^<]+)<\/th><td[^>]*>([\s\S]*?)<\/td><td[^>]*>([\s\S]*?)<\/td><\/tr>/g,
    ),
  ];
  if (rows.length < 40) {
    throw new SourceFormatError(
      `NTTドコモの通信状況表の行数が想定と違います (${rows.length})`,
    );
  }
  const items: EventInput[] = [];
  const seenAreas = new Set<string>();
  for (const m of rows.slice(0, 200)) {
    const area = capText(decodeHtmlEntities(m[1]!).trim(), 100);
    if (!area || seenAreas.has(area)) continue;
    seenAreas.add(area);
    const statusCell = m[2]!;
    const icon = statusCell.match(
      /\/images_osp\/info\/status\/(img_[a-z0-9_]+\.png)/,
    );
    const dataStatus =
      capText(statusCell.match(/data-status="([^"]*)"/)?.[1] ?? '', 20) || null;
    const alt =
      capText(
        decodeHtmlEntities(statusCell.match(/alt="([^"]*)"/)?.[1] ?? ''),
        100,
      ) || null;
    if (!icon && dataStatus === null) {
      throw new SourceFormatError(
        `NTTドコモの通信状況表で ${area} の状態を読めませんでした`,
      );
    }
    const isNormal = icon ? icon[1] === 'img_good.png' : dataStatus === '0';
    if (isNormal) continue;
    const label = capText(
      (icon && DOCOMO_STATUS_LABELS[icon[1]!]) || alt || '障害が発生しています',
      100,
    );
    const remarks = decodeHtmlEntities(m[3]!.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    const status = icon?.[1] === 'img_bad.png' ? 'down' : 'degraded';
    items.push({
      sourceId: 'telecom-outage',
      externalId: `telecom-docomo-${area}`,
      kind: 'telecom-outage',
      title: `通信障害 NTTドコモ ${area} ${label}`,
      body: remarks || null,
      region: area,
      severity: status === 'down' ? 'medium' : 'low',
      metadata: {
        // --------------------------------------------------------
        // a2s互換契約。carrier は enum、carrierName は表示名、
        // areas は {name, status} の配列である。
        // --------------------------------------------------------
        carrier: 'docomo',
        carrierName: 'NTTドコモ',
        areas: [{name: area, status}],
        status,
        statusLabel: label,
        area,
        statusIcon: icon?.[1] ?? null,
        dataStatus,
        scopeKey: 'carrier:docomo',
        sourceUrl: 'https://www.docomo.ne.jp/info/status/',
      },
    });
  }
  return items;
}

/**
 * ----------------------------------------------------------------
 * SoftBank / Rakuten は障害通知を詳細ページのリストとして公開する
 * （ステータス表なし）。タイトルが障害を示す間は通知が有効で、
 * 復旧するとタイトルが【復旧】/【回復】接頭辞で書き換わり、
 * active set から外れてイベントが解決する。メンテナンス通知は
 * 障害ではない。詳細リンクの形は 2026-12-12 に確認済み
 * （SoftBank /mobile/info/personal/important/YYYYMMDD-NN/、
 * Rakuten /information/failure/<id>/）。楽天はリンクの形＋
 * リンクテキストだけをキーとし、「リンクが見つからない」を
 * 形式エラー（不明）として扱い、全て問題なしには決してしない。
 * ソフトバンクは公式 JSON（parseSoftbankTelecom 参照）を使う。
 * 旧生ペイロードの softbankHtml（静的 HTML）も再処理用に読める。
 * ----------------------------------------------------------------
 */
/**
 * ------------------------------------------------------------------
 * 通知1件の取捨とイベント化（HTML 一覧と SoftBank JSON で共通）。
 * 復旧・メンテナンス・障害文言でないものは null。
 * ------------------------------------------------------------------
 */
function noticeItem(
  carrier: Exclude<TelecomCarrier, 'docomo'>,
  id: string,
  rawTitle: string,
  detailUrl: string,
): EventInput | null {
  const title = capText(rawTitle.replace(/\s+/g, ' ').trim(), 300);
  if (!title) return null;
  if (/^【(復旧|回復|解消)】/.test(title)) return null;
  if (
    /メンテナンス|工事のお知らせ/.test(title) &&
    !/ご利用できない|ご利用いただけない/.test(title)
  )
    return null;
  if (
    !/ご利用できない|ご利用いただけない|ご利用しづらい|通信障害|障害が発生|接続できない|つながりにくい|通信サービスに影響/.test(
      title,
    )
  ) {
    return null;
  }
  const status = /ご利用できない|ご利用いただけない|接続できない/.test(title)
    ? 'down'
    : 'degraded';
  const areas = PREFECTURE_NAMES.filter(name => title.includes(name)).map(
    name => ({name, status}),
  );
  const reportedAt =
    carrier === 'softbank' &&
    jstIsoOrNull(+id.slice(0, 4), +id.slice(4, 6), +id.slice(6, 8))
      ? `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`
      : null;
  return {
    sourceId: 'telecom-outage',
    externalId: `telecom-${carrier}-${id}`,
    kind: 'telecom-outage',
    title: `通信障害 ${TELECOM_CARRIERS[carrier]} ${title}`.slice(0, 160),
    body: null,
    region: areas[0]?.name ?? null,
    severity: status === 'down' ? 'medium' : 'low',
    metadata: {
      carrier,
      carrierName: TELECOM_CARRIERS[carrier],
      areas,
      status,
      reportedAt,
      detail: title.slice(0, 200),
      scopeKey: `carrier:${carrier}`,
      sourceUrl: detailUrl,
    },
  };
}

function parseNoticeTelecom(
  carrier: Exclude<TelecomCarrier, 'docomo'>,
  htmlPages: string[],
): EventInput[] {
  const linkPattern =
    carrier === 'softbank'
      ? /<a[^>]+href="([^"]*\/mobile\/info\/personal\/important\/(\d{8}-\d{2})\/?)"[^>]*>([\s\S]*?)<\/a>/g
      : /<a[^>]+href="([^"]*\/information\/failure\/(\d+)\/?)"[^>]*>([\s\S]*?)<\/a>/g;
  const baseOrigin =
    carrier === 'softbank'
      ? 'https://www.softbank.jp'
      : 'https://network.mobile.rakuten.co.jp';
  const seen = new Set<string>();
  const items: EventInput[] = [];
  let linksFound = 0;
  for (const html of htmlPages.slice(0, 3)) {
    for (const m of [...html.matchAll(linkPattern)].slice(0, 500)) {
      linksFound += 1;
      const id = m[2]!;
      if (seen.has(id)) continue;
      seen.add(id);
      // ------------------
      // 詳細リンクは事業者の公式オリジンだけを許可する。
      // ------------------
      let detailUrl: string;
      try {
        const url = new URL(m[1]!, baseOrigin);
        if (url.origin !== baseOrigin) continue;
        detailUrl = url.toString();
      } catch {
        continue;
      }
      const title = decodeHtmlEntities(m[3]!.replace(/<[^>]+>/g, ' '));
      const item = noticeItem(carrier, id, title, detailUrl);
      if (item) items.push(item);
    }
  }
  if (linksFound === 0) {
    throw new SourceFormatError(
      `${TELECOM_CARRIERS[carrier]}の障害情報一覧の形式を認識できませんでした`,
    );
  }
  return items;
}

/**
 * ----------------------------------------------------------------
 * ソフトバンク公式 JSON（CreateJson）。形は
 * {total_count, data: [{month, list: [{title, url, date, ...}]}],
 * year} で、2026-12-12 に実機で確認した（当時は全9件が
 * 【復旧】済み）。data が空配列で total_count 0 は「掲載なし」
 * ＝正常な全件なしであり、形式エラーではない。data が null
 * （language 不一致時など）や想定外の形は不明として形式エラー。
 * 通知の取捨（復旧・メンテナンス・障害文言）は HTML 版と共通の
 * noticeItem に寄せ、構造化データのまま処理する。
 * ----------------------------------------------------------------
 */
function parseSoftbankTelecom(rawJson: string): EventInput[] {
  const data = obj(parseJson(rawJson));
  if (
    !Array.isArray(data.data) ||
    typeof data.total_count !== 'number' ||
    !Number.isInteger(data.total_count) ||
    data.total_count < 0
  ) {
    throw new SourceFormatError(
      'ソフトバンクの障害情報 JSON の形式を認識できませんでした',
    );
  }
  const items: EventInput[] = [];
  const seen = new Set<string>();
  let listed = 0;
  for (const rawMonth of data.data.slice(0, 24)) {
    const list = obj(rawMonth).list;
    if (!Array.isArray(list)) {
      throw new SourceFormatError(
        'ソフトバンクの障害情報 JSON の形式を認識できませんでした',
      );
    }
    for (const rawItem of list.slice(0, 500)) {
      const item = obj(rawItem);
      const title = typeof item.title === 'string' ? item.title : null;
      const url = typeof item.url === 'string' ? item.url : null;
      const idMatch = url?.match(
        /\/mobile\/info\/personal\/important\/(\d{8}-\d{2})\/?$/,
      );
      if (!title || !url || !idMatch) {
        throw new SourceFormatError(
          'ソフトバンクの障害情報 JSON の項目形式を認識できませんでした',
        );
      }
      // ------------------
      // 公式オリジン外の URL を詳細リンクにしない。
      // ------------------
      let detailUrl: string;
      try {
        const parsed = new URL(url, 'https://www.softbank.jp');
        if (parsed.origin !== 'https://www.softbank.jp') {
          throw new SourceFormatError(
            'ソフトバンクの障害情報 JSON の項目形式を認識できませんでした',
          );
        }
        detailUrl = parsed.toString();
      } catch (err) {
        if (err instanceof SourceFormatError) throw err;
        throw new SourceFormatError(
          'ソフトバンクの障害情報 JSON の項目形式を認識できませんでした',
        );
      }
      listed += 1;
      const id = idMatch[1]!;
      if (seen.has(id)) continue;
      seen.add(id);
      const event = noticeItem('softbank', id, title, detailUrl);
      if (event) items.push(event);
    }
  }
  if (listed === 0 && data.total_count !== 0) {
    // ------------------
    // 掲載なし。total_count と食い違う場合は不明とする。
    // ------------------
    throw new SourceFormatError(
      'ソフトバンクの障害情報 JSON の件数が一致しませんでした',
    );
  }
  return items;
}

interface TelecomBundle {
  docomoHtml: string | null;
  softbankJson?: string | null;
  // ------------------
  // 旧生ペイロード互換（静的 HTML。再処理用）。
  // ------------------
  softbankHtml?: string | null;
  rakutenHtmls: string[];
  rakutenComplete: boolean;
  carrierErrors: Partial<Record<TelecomCarrier, string>>;
}

function parseTelecomBundle(raw: string): {
  events: EventInput[];
  scopes: string[];
  complete: boolean;
  partialErrors: string[];
} {
  // ------------------
  // 旧生ペイロードは Docomo ページのみである。
  // ------------------
  if (!raw.trimStart().startsWith('{')) {
    return {
      events: parseDocomoTelecom(raw),
      scopes: ['carrier:docomo'],
      complete: false,
      partialErrors: [],
    };
  }
  const rawBundle = obj(parseJson(raw));
  const bundle: TelecomBundle = {
    docomoHtml:
      typeof rawBundle.docomoHtml === 'string' ? rawBundle.docomoHtml : null,
    softbankJson:
      typeof rawBundle.softbankJson === 'string'
        ? rawBundle.softbankJson
        : null,
    softbankHtml:
      typeof rawBundle.softbankHtml === 'string'
        ? rawBundle.softbankHtml
        : null,
    rakutenHtmls: arr(rawBundle.rakutenHtmls)
      .filter((h): h is string => typeof h === 'string')
      .slice(0, 3),
    rakutenComplete: rawBundle.rakutenComplete === true,
    carrierErrors: {},
  };
  for (const carrier of Object.keys(TELECOM_CARRIERS) as TelecomCarrier[]) {
    const message = obj(rawBundle.carrierErrors)[carrier];
    if (typeof message === 'string' && message) {
      bundle.carrierErrors[carrier] = safeErrorText(message);
    }
  }
  const events: EventInput[] = [];
  const scopes: string[] = [];
  /* -------------------------------------------------------------
     事業者単位の失敗分離。取得失敗（carrierErrors）も形式エラーも、
     その事業者を不明として記録しスコープ外にするだけで、他社の
     イベントは捨てない。全事業者が読めない場合のみ例外とする。
     ------------------------------------------------------------- */
  const partialErrors: string[] = [];
  const readable = new Set<TelecomCarrier>();
  const attempt = (carrier: TelecomCarrier, run: () => EventInput[]): void => {
    try {
      events.push(...run());
      readable.add(carrier);
    } catch (err) {
      partialErrors.push(`${TELECOM_CARRIERS[carrier]}: ${safeErrorText(err)}`);
    }
  };
  if (typeof bundle.docomoHtml === 'string') {
    attempt('docomo', () => parseDocomoTelecom(bundle.docomoHtml!));
    if (readable.has('docomo')) scopes.push('carrier:docomo');
  }
  if (typeof bundle.softbankJson === 'string') {
    attempt('softbank', () => parseSoftbankTelecom(bundle.softbankJson!));
    if (readable.has('softbank')) scopes.push('carrier:softbank');
  } else if (typeof bundle.softbankHtml === 'string') {
    attempt('softbank', () =>
      parseNoticeTelecom('softbank', [bundle.softbankHtml!]),
    );
    if (readable.has('softbank')) scopes.push('carrier:softbank');
  }
  if (Array.isArray(bundle.rakutenHtmls) && bundle.rakutenHtmls.length > 0) {
    attempt('rakuten', () =>
      parseNoticeTelecom('rakuten', bundle.rakutenHtmls),
    );
    // -----------------------------------------------------------
    // 長期化した通知は1ページ目から押し出され得る。不在を証明する
    // のは3ページ全ての取得のみであり、部分取得では決して閉じない。
    // -----------------------------------------------------------
    if (readable.has('rakuten') && bundle.rakutenComplete) {
      scopes.push('carrier:rakuten');
    }
  }
  for (const carrier of Object.keys(TELECOM_CARRIERS) as TelecomCarrier[]) {
    const fetchError = bundle.carrierErrors?.[carrier];
    if (fetchError && !scopes.includes(`carrier:${carrier}`)) {
      partialErrors.push(`${TELECOM_CARRIERS[carrier]}: ${fetchError}`);
    }
  }
  if (readable.size === 0) {
    throw new SourceFormatError(
      '通信障害情報を1事業者も読み取れませんでした' +
        (partialErrors.length ? ` (${partialErrors.join('; ')})` : ''),
    );
  }
  return {
    events,
    scopes,
    complete: scopes.length === 3,
    partialErrors,
  };
}

/**
 * --------------------------------------------------------------
 * Webクライアントが検証する3キャリア（docomo / softbank / rakuten）の
 * 通信障害。各キャリアは独立に取得する。1キャリアの失敗はその
 * イベントに触れず（そのスコープが単に対象外になる）、他はなお
 * 更新する。ポーリングが失敗するのは全失敗の場合のみ。条件。
 * 3社とも障害通知の再配布ライセンスを認めていないため、ソースは
 * opt-in / 内部向けのままで、イベントはステータス事実＋リンク
 * のみを持つ（docs/data-sources.md）。
 * --------------------------------------------------------------
 */
export const telecomOutageAdapter: SourceAdapter = Object.freeze<SourceAdapter>(
  {
    id: 'telecom-outage',
    pollIntervalSec: 600,
    requiresCredential: false,
    async fetch(ctx): Promise<RawPayload> {
      const bundle: TelecomBundle = {
        docomoHtml: null,
        softbankJson: null,
        rakutenHtmls: [],
        rakutenComplete: false,
        carrierErrors: {},
      };
      const failures: unknown[] = [];
      const attempt = async (
        carrier: TelecomCarrier,
        run: () => Promise<void>,
      ): Promise<void> => {
        try {
          await run();
        } catch (err) {
          failures.push(err);
          bundle.carrierErrors[carrier] = safeErrorText(err);
        }
      };
      await Promise.all([
        attempt('docomo', async () => {
          bundle.docomoHtml = (
            await fetchText(ctx, 'https://www.docomo.ne.jp/info/status/')
          ).body;
        }),
        attempt('softbank', async () => {
          bundle.softbankJson = (await fetchText(ctx, SOFTBANK_LIST_URL)).body;
        }),
        attempt('rakuten', async () => {
          const results = await mapLimitSettled(
            RAKUTEN_LIST_URLS,
            3,
            async url => (await fetchText(ctx, url)).body,
          );
          const failuresForPages = results.filter(
            (r): r is Error => r instanceof Error,
          );
          bundle.rakutenHtmls = results.filter(
            (r): r is string => typeof r === 'string',
          );
          if (bundle.rakutenHtmls.length === 0 && failuresForPages.length) {
            throw failuresForPages[0];
          }
          bundle.rakutenComplete = failuresForPages.length === 0;
          if (failuresForPages.length) {
            // ------------------
            // 部分取得も不明として記録する（閉じない）。
            // ------------------
            bundle.carrierErrors.rakuten =
              '一覧の一部ページを取得できませんでした: ' +
              safeErrorText(failuresForPages[0]);
          }
        }),
      ]);
      if (
        bundle.docomoHtml === null &&
        bundle.softbankJson === null &&
        bundle.rakutenHtmls.length === 0
      ) {
        throw (
          failures[0] ??
          new Error('通信障害情報を全事業者とも取得できませんでした')
        );
      }
      return {body: JSON.stringify(bundle), contentType: 'application/json'};
    },
    parse(raw) {
      return parseTelecomBundle(raw).events;
    },
    parseActiveSet(raw) {
      const {events, scopes, complete, partialErrors} = parseTelecomBundle(raw);
      return {
        events,
        coverage: {
          scopes,
          complete,
          ...(partialErrors.length ? {partialErrors} : {}),
        },
      };
    },
  },
);

/* ================================================================== */
