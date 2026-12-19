import type {EventInput, Kind} from '@atlas-earth-signal/earth-signal-core';
import {
  fetchText,
  normalizeJstTimestamp,
  parseJson,
  SourceFormatError,
  str,
} from './adapter.ts';
import type {SourceAdapter} from './adapter.ts';
import {
  applyJmaDetail,
  jmaDetailCacheGet,
  jmaDetailCacheSet,
  parseJmaDetail,
  validateJmaDetail,
  JMA_DETAIL_CONCURRENCY,
  JMA_DETAIL_KIND_PRIORITY,
  JMA_DETAIL_MAX_PER_POLL,
} from './jma-detail.ts';
import type {JmaDetail} from './jma-detail.ts';
import {
  arr,
  isoOrNull,
  mapLimit,
  obj,
  telegramRegionFromHeadline,
  xmlTagText,
} from './shared.ts';
import {
  applyTsunamiDetail,
  canonicalTsunamiTelegramUrl,
  isNewTsunamiTelegramCode,
  parseTsunamiDetail,
  tsunamiDetailCacheGet,
  tsunamiDetailCacheSet,
  validateTsunamiDetail,
} from './tsunami.ts';
import type {TsunamiDetail} from './tsunami.ts';

/**
 * ------------------------------------------------------------------
 * 気象庁アダプタ（東京地方予報と防災情報 XML フィード）。
 * 詳細電文の取得は節度を持ち、失敗してもフィード自体は落とさない。
 * ------------------------------------------------------------------
 */

export const jmaAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'jma',
  pollIntervalSec: 600,
  requiresCredential: false,
  fetch: ctx =>
    fetchText(
      ctx,
      'https://www.jma.go.jp/bosai/forecast/data/forecast/130000.json',
    ),
  parse(raw) {
    const data = parseJson(raw);
    if (!Array.isArray(data)) {
      throw new SourceFormatError(
        '気象庁 天気予報の応答形式を認識できませんでした（配列ではありません）',
      );
    }
    const out: EventInput[] = [];
    for (const rawEntry of data.slice(0, 20)) {
      const entry = obj(rawEntry);
      const series = arr(entry.timeSeries);
      if (!series.length) continue;
      const first = obj(series[0]);
      const areaWrap = obj(arr(first.areas)[0]);
      const area = obj(areaWrap.area);
      const weather = str(arr(areaWrap.weathers)[0]);
      out.push({
        sourceId: 'jma',
        // ------------------------------------------------------
        // 地域ごとに安定。新規発行ごとに新しいイベントを作って旧を
        // 取り残すのではなく、同じイベントを更新する。
        // ------------------------------------------------------
        externalId: `jma-forecast-${str(area.code) ?? 'x'}`,
        kind: 'forecast',
        title: `天気予報 ${str(area.name) ?? ''}`.trim(),
        body: weather,
        region: str(area.name),
        severity: 'info',
        occurredAt: isoOrNull(str(entry.reportDatetime)),
      });
    }
    return out;
  },
  parseActiveSet(raw) {
    const events = jmaAdapter.parse(raw);
    // -------------------------------------------------------------
    // 空の parse 結果は予報が消えたのではなく形が変わったことを
    // 意味する。coverage はなく、不在で期限切れになるものはない。
    // -------------------------------------------------------------
    return {
      events,
      coverage: events.length ? {scopes: null, complete: true} : null,
    };
  },
});

/*
 * ------------------
 * JMA 防災情報 XML フィード
 * ------------------
 */
/**
 * ------------------------------------------------------------------
 * 公開 Atom フィード4件（eqvol / extra / regular / other）。
 * エントリが持つのは電文タイトル、author、見出し内容、電文 URL
 * （ファイル名にデータ種別コードと地域コードが埋め込まれる）のみ。
 * 本文のない種別では詳細 XML を節度を持って取得する
 * （jma-detail.ts 参照）。分類はタイトルによるが、コードベースの
 * 重複抑止を伴う。JMA は同じ警報の電文変種を複数発行する
 * （VPWW53 集約＋VPWW54＋R06 分割 VPWW55-61、VPFJ50/VPFJ51 など）
 * ため、イベントになれるのは1つだけであり、そうでなければ全警報が
 * 増殖してしまう。
 *
 * 集合型種別（warning / forecast / outlook / marine-* /
 * weather-info / sediment / flood）はコード＋地域ごとに安定した
 * externalId を使い、再発行で同じイベントを更新し、全解除の
 * 見出しで解決する。単発型種別は電文 URL を保持する。不明な
 * タイトルは eqvol（歴史的既定は quake）以外では除外し、種別を
 * 推測することは決してない。
 * ------------------------------------------------------------------
 */
const JMA_FEEDS = [
  ['eqvol', 'https://www.data.jma.go.jp/developer/xml/feed/eqvol.xml'],
  ['extra', 'https://www.data.jma.go.jp/developer/xml/feed/extra.xml'],
  ['regular', 'https://www.data.jma.go.jp/developer/xml/feed/regular.xml'],
  ['other', 'https://www.data.jma.go.jp/developer/xml/feed/other.xml'],
] as const;

/**
 * ------------------
 * 同じ報告の別変種と重複する電文コード。
 * ------------------
 */
const JMA_DUPLICATE_CODES = new Set([
  // -----------------------------------------------------------------
  // VPWW53（特別警報・警報・注意報）は集約版。54 は H27 版、
  // 55-61 は R06 の現象別分割版である。
  // -----------------------------------------------------------------
  'VPWW54',
  'VPWW55',
  'VPWW56',
  'VPWW57',
  'VPWW58',
  'VPWW59',
  'VPWW60',
  'VPWW61',
  // -----------------------------------------------------------------
  // VPWP50（時系列情報）と VPWS50（集約定時通報）は R06 の別表現で、
  // 同じ警報・注意報を区域別／全国集約で再掲する。VPWW53 の区域別
  // 系列と併せてイベント化すると警報が約3倍に増殖するため除外する。
  // -----------------------------------------------------------------
  'VPWP50',
  'VPWS50',
  // ------------------
  // 解説情報の変種は気象情報の見出しと重複する。
  // ------------------
  'VPFJ51',
  'VPCJ51',
]);

const JMA_SET_KINDS = new Set<Kind>([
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
 * 集合型系列を最新電文1件へ集約する。Atom フィードは現在集合では
 * なく履歴ウィンドウで、同じ区域の過去電文（解除見出しを含む）が
 * 新しい順に何件も並ぶ。全件を順に取り込むとポーリングごとに
 * 履歴を再生し、解除→再発表の往復と内容不変の更新遷移が毎回
 * 発生して、最終状態も最古電文のものになってしまう。系列
 * （externalId）ごとに発表時刻が最新の電文だけを残す。
 * ------------------------------------------------------------------
 */
function collapseJmaSetSeries(events: EventInput[]): EventInput[] {
  const out: EventInput[] = [];
  const indexBySeries = new Map<string, number>();
  for (const event of events) {
    if (!JMA_SET_KINDS.has(event.kind) || !event.externalId) {
      out.push(event);
      continue;
    }
    const index = indexBySeries.get(event.externalId);
    if (index === undefined) {
      indexBySeries.set(event.externalId, out.length);
      out.push(event);
      continue;
    }
    const kept = out[index]!;
    // ------------------
    // オフセット表記が違っても実時刻で比較する。
    // ------------------
    const eventMs = Date.parse(event.occurredAt ?? '');
    const keptMs = Date.parse(kept.occurredAt ?? '');
    if (!Number.isNaN(eventMs) && (Number.isNaN(keptMs) || eventMs > keptMs)) {
      out[index] = event;
    }
  }
  return out;
}

function classifyJmaTitle(title: string): Kind | null {
  if (title.includes('緊急地震速報')) return 'eew';
  if (title.includes('津波')) return 'tsunami';
  if (title.includes('竜巻')) return 'tornado';
  if (title.includes('記録的短時間大雨')) return 'record-rain';
  if (title.includes('線状降水帯')) return 'linear-rain';
  if (title.includes('土砂災害警戒')) return 'sediment';
  if (title.includes('洪水')) return 'flood';
  if (
    title.includes('噴火') ||
    title.includes('火山') ||
    title.includes('降灰')
  )
    return 'volcano';
  if (title.includes('台風')) return 'typhoon';
  if (title.includes('海上警報')) return 'marine-warning';
  if (title.includes('海上予報')) return 'marine-forecast';
  // -------------------------------------------------------------
  // 週間天気予報（VPFW50）と府県天気概況（VPFG50）は forecast
  // （category weekly / overview）。outlook は早期注意・早期
  // 天候・季節予報・2週間気温予報のみで、a2s互換の category
  // 語彙に合わせる（2026-12-12 実データで件数が一致した）。
  // -------------------------------------------------------------
  if (
    title.includes('早期注意情報') ||
    title.includes('警報級の可能性') ||
    title.includes('早期天候情報') ||
    title.includes('季節予報') ||
    title.includes('か月予報') ||
    title.includes('暖候期予報') ||
    title.includes('寒候期予報') ||
    title.includes('2週間気温予報') ||
    title.includes('２週間気温予報')
  )
    return 'outlook';
  if (title.includes('天気予報') || title.includes('天気概況')) {
    return 'forecast';
  }
  if (title.includes('気象情報') || title.includes('気象解説情報'))
    return 'weather-info';
  if (title.includes('熱中症')) return 'heat';
  if (title.includes('潮位')) return 'tide-info';
  if (
    title.includes('南海トラフ') ||
    title.includes('後発地震注意情報') ||
    title.includes('地震活動の見通し') ||
    title.includes('地震に関する情報')
  )
    return 'quake-advisory';
  if (title.includes('警報') || title.includes('注意報')) return 'warning';
  if (title.includes('地震') || title.includes('震度')) return 'quake';
  return null;
}

function jmaSeverity(
  kind: Kind,
  title: string,
  content: string | null,
): EventInput['severity'] {
  // -----------------------------------------------------------------
  // 【...】見出しの後のテキストで判定する。見出し自体は注意報のみの
  // 報告でも常に警報・注意報を含む。
  // -----------------------------------------------------------------
  const body = (content ?? '').replace(/^【[^】]+】/, '');
  const text = `${title} ${body}`;
  switch (kind) {
    case 'warning':
      if (body.includes('特別警報') && !body.includes('解除'))
        return 'critical';
      return /警報/.test(body) && !/警報級/.test(body) ? 'medium' : 'low';
    case 'marine-warning':
      return /警報/.test(body) ? 'medium' : 'low';
    case 'sediment':
      // ------------------
      // 解除報は警戒中と同格にしない。
      // ------------------
      return body.includes('解除') && !body.includes('警戒中') ? 'low' : 'high';
    case 'record-rain':
    case 'linear-rain':
      return 'high';
    case 'flood':
      // ------------------
      // 洪水予報の段階（氾濫発生＞氾濫危険＞氾濫警戒＞氾濫注意）。
      // ------------------
      if (text.includes('氾濫発生')) return 'critical';
      if (/氾濫危険|警報|危険/.test(text)) return 'high';
      if (text.includes('氾濫警戒')) return 'medium';
      return 'low';
    case 'volcano':
      if (body.includes('解除')) return 'low';
      return /噴火警報|噴火速報/.test(text) ? 'high' : 'medium';
    case 'heat':
      return text.includes('特別警戒') ? 'medium' : 'low';
    case 'typhoon':
      return text.includes('暴風') ? 'high' : 'medium';
    case 'quake-advisory':
      // ------------------
      // 南海トラフ臨時情報と後発地震注意情報は、防災対応を
      // 呼びかける情報であり high。見出しだけの地震報より
      // 下に置かない。
      // ------------------
      // ------------------
      // 調査終了は終端であり、調査中・注意呼びかけと同格にしない。
      // ------------------
      if (text.includes('調査終了')) return 'low';
      return text.includes('南海トラフ') || text.includes('後発地震注意情報')
        ? 'high'
        : 'low';
    case 'outlook':
      return title.includes('警報級') ? 'low' : 'info';
    case 'forecast':
    case 'marine-forecast':
    case 'weather-info':
      return 'info';
    case 'tide-info':
      return 'low';
    default:
      // ------------------
      // inferSeverity が判定する（quake/eew/tsunami/...）
      // ------------------
      return undefined;
  }
}

/**
 * ------------------
 * 【...】見出し接頭辞から報告種別接尾辞を除いた地域。
 * ------------------
 */
function jmaRegion(content: string | null): string | null {
  const m = content?.match(/^【([^】]+)】/);
  if (!m) return null;
  // ------------------
  // 地域抽出はdmdss経路と共有する。発表官署名は地域にしない
  // （経路で地域が食い違い同一電文が合流できなくなっていた）。
  // ------------------
  return telegramRegionFromHeadline(m[1]!);
}

/**
 * ------------------
 * 気象庁XMLフィードをイベントへ変換する。項目がなければ形式エラー。
 * ------------------
 */
export function parseJmaXmlFeed(raw: string, feedName: string): EventInput[] {
  if (!raw.includes('<feed') && !raw.includes('<entry')) {
    throw new SourceFormatError(
      `気象庁 ${feedName} フィードに項目がありませんでした（形式変更の疑いがあります）`,
    );
  }
  const out: EventInput[] = [];
  const seen = new Set<string>();
  // --------------------------------------------------------------
  // 津波新旧電文（VTSE41/42・VTSE51/53）の同一発表は正規形 URL
  // で束ね、情報量の多い新電文（b）を優先する。並行配信期間中は
  // 同一バッチに両方が並ぶため、汎用の重複判定より先に処理する。
  // --------------------------------------------------------------
  const tsunamiPairIndex = new Map<string, {index: number; isNew: boolean}>();
  for (const m of [...raw.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(
    0,
    2000,
  )) {
    const block = m[1]!;
    const title = xmlTagText(block, 'title');
    const id = xmlTagText(block, 'id');
    if (!title || !id) continue;
    const codeMatch = id.match(/_([A-Z]{4}\d{2})_(\d{6})\.xml/);
    const code = codeMatch?.[1] ?? null;
    const areaCode = codeMatch?.[2] ?? null;
    if (code && JMA_DUPLICATE_CODES.has(code)) continue;
    const content = xmlTagText(block, 'content');
    const kind =
      // ------------------
      // コードで種別が一意に決まる電文はコードを優先する。
      // 標題判定だけだと後発地震注意情報が通常の地震報へ、
      // 熱中症警戒アラートが警報・注意報へ落ちていた。未知標題の
      // eqvol電文を一律quakeにする前に、火山・津波コードを
      // 先に拾う。
      // ------------------
      code?.startsWith('VYSE')
        ? 'quake-advisory'
        : code?.startsWith('VPFT')
          ? 'heat'
          : code?.startsWith('VFVO') || code?.startsWith('VFSV')
            ? 'volcano'
            : code?.startsWith('VTSE')
              ? 'tsunami'
              : code === 'VXSE43' || code === 'VXSE44' || code === 'VXSE45'
                ? 'eew'
                : content?.includes('線状降水帯')
                  ? // ------------------
                    // 旧形式は標題が全般気象情報で、見出しにだけ
                    // 線状降水帯発生が出る。
                    // ------------------
                    'linear-rain'
                  : (classifyJmaTitle(title) ??
                    (feedName === 'eqvol' ? 'quake' : null));
    if (!kind) continue;
    const author = xmlTagText(block, 'name');
    const isTsunamiPair =
      kind === 'tsunami' &&
      (code === 'VTSE41' ||
        code === 'VTSE42' ||
        code === 'VTSE51' ||
        code === 'VTSE53');
    const tsunamiPairKey = isTsunamiPair
      ? canonicalTsunamiTelegramUrl(id)
      : null;
    const keptPair = tsunamiPairKey
      ? tsunamiPairIndex.get(tsunamiPairKey)
      : undefined;
    // ------------------
    // 保持済みが新電文、または今回が現行電文なら劣化コピーを捨てる。
    // ------------------
    if (keptPair && (keptPair.isNew || !isNewTsunamiTelegramCode(code))) {
      continue;
    }
    if (!isTsunamiPair) {
      // ----------------------------------------------------------
      // 同一バッチ内の同じ kind+author+headline は重複変種
      // （例: 全般海上警報 H29/R08 の組）。最初を保持する。
      // ----------------------------------------------------------
      const dedupeKey = `${kind}|${author ?? ''}|${content ?? title}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
    }
    let headline = content?.match(/^【([^】]+)】/)?.[1] ?? null;
    // ------------------------------------------------------------
    // 降灰予報の見出しは「火山名　桜島　降灰予報（定時）」の形。
    // 火山が地域、報告種別がタイトルである。
    // ------------------------------------------------------------
    let volcanoRegion: string | null = null;
    const volcanoHead = headline?.match(/^火山名[　\s]+(\S+?)[　\s]+(.+)$/);
    if (volcanoHead) {
      volcanoRegion = volcanoHead[1]!;
      headline = `${volcanoHead[2]!} ${volcanoHead[1]!}`;
    }
    const afterHeadline = content?.replace(/^【[^】]+】/, '') ?? '';
    const allClear =
      /^(注意報|警報|警報・注意報|特別警報・警報・注意報|土砂災害警戒情報|竜巻注意情報|噴火警報)を解除|調査終了/.test(
        afterHeadline,
      );
    const event: EventInput = {
      sourceId: 'jma-xml',
      // ------------------------------------------------------------
      // 津波新電文の externalId は現行コードへ寄せた正規形 URL と
      // し、新旧どちらの形式で届いても同一発表が同じ行へ入る。
      // 現行電文の externalId は従来どおり変わらない。
      // ------------------------------------------------------------
      externalId:
        JMA_SET_KINDS.has(kind) && code && areaCode
          ? `jma-xml:${code}:${areaCode}`
          : (tsunamiPairKey ?? id),
      kind,
      title: headline ?? title,
      // ----------------------------------------------------------
      // Atom の内容は見出しのみ。それを本文として繰り返しても
      // 何も加わらない。見出しの後のテキストがあれば保持する。
      // ----------------------------------------------------------
      body: afterHeadline.trim() || null,
      region: volcanoRegion ?? jmaRegion(content),
      severity: jmaSeverity(kind, title, content),
      state:
        allClear &&
        (kind === 'warning' ||
          kind === 'marine-warning' ||
          kind === 'sediment' ||
          kind === 'flood' ||
          kind === 'tornado' ||
          kind === 'volcano' ||
          kind === 'quake-advisory')
          ? 'resolved'
          : 'active',
      occurredAt: normalizeJstTimestamp(xmlTagText(block, 'updated')),
      metadata: {
        feed: feedName,
        telegramTitle: title,
        code,
        author,
        telegramUrl: id,
        // ----------------------------------------------------------
        // JMA 地震／津波電文の値は暫定値。その他種別にはここでは
        // 値ステータスの概念がない。
        // ----------------------------------------------------------
        reviewStatus:
          kind === 'quake' || kind === 'eew' || kind === 'tsunami'
            ? 'preliminary'
            : null,
        sourceUpdatedAt: normalizeJstTimestamp(xmlTagText(block, 'updated')),
      },
    };
    if (tsunamiPairKey) {
      if (keptPair) {
        // ------------------
        // 現行電文を先に保持していた場合は新電文で置き換える。
        // ------------------
        out[keptPair.index] = event;
        tsunamiPairIndex.set(tsunamiPairKey, {
          index: keptPair.index,
          isNew: true,
        });
      } else {
        tsunamiPairIndex.set(tsunamiPairKey, {
          index: out.length,
          isNew: isNewTsunamiTelegramCode(code),
        });
        out.push(event);
      }
    } else {
      out.push(event);
    }
  }
  // ------------------
  // 履歴ウィンドウの再生を防ぐため系列ごとに最新だけ残す。
  // ------------------
  return collapseJmaSetSeries(out);
}

/**
 * ------------------
 * 気象庁XMLフィード群のアダプタ。詳細取得で本文を補う。
 * ------------------
 */
export const jmaXmlAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'jma-xml',
  // --------------------------------------------------------------
  // 1ポーリングで4フィード。毎分更新されるため2分で十分であり、
  // eqvol のみの60s と比べて要求率は半分になる。
  // --------------------------------------------------------------
  pollIntervalSec: 120,
  requiresCredential: false,
  async fetch(ctx) {
    // ------------------
    // 4フィードを並行取得する。1件の失敗で全体を落とす（部分集合で系列を誤判定しない）。
    // ------------------
    const parts = await mapLimit(JMA_FEEDS, 4, async ([name, url]) => {
      const {body} = await fetchText(ctx, url);
      return `<!-- atlas-feed:${name} -->\n${body}`;
    });
    const feedRaw = parts.join('\n');
    // ------------------------------------------------------------
    // Atom エントリに使える本文がない種別（forecast/outlook/
    // marine/…）や、カードに構造化された事実が必要な種別（警報現象、
    // 火山レベル／座標）向けの詳細 XML。節度ある取得とする。不変
    // URL キャッシュ、ポーリングごとの上限、優先種別が先、同時実行
    // 上限。詳細取得の失敗でフィードを失敗させることは決してない。
    // ------------------------------------------------------------
    const events = jmaXmlAdapter.parse(feedRaw);
    const candidates = events
      .filter(
        e =>
          JMA_DETAIL_KIND_PRIORITY[e.kind] !== undefined &&
          typeof e.metadata?.telegramUrl === 'string' &&
          (e.metadata.telegramUrl as string).startsWith(
            'https://www.data.jma.go.jp/',
          ),
      )
      .sort(
        (a, b) =>
          (JMA_DETAIL_KIND_PRIORITY[a.kind] ?? 9) -
          (JMA_DETAIL_KIND_PRIORITY[b.kind] ?? 9),
      );
    const details = new Map<string, JmaDetail>();
    const toFetch: string[] = [];
    const queued = new Set<string>();
    const queueDetail = (e: (typeof candidates)[number]): void => {
      const url = e.metadata!.telegramUrl as string;
      if (details.has(url) || queued.has(url)) return;
      const cached = jmaDetailCacheGet(url);
      if (cached) details.set(url, cached);
      else if (toFetch.length < JMA_DETAIL_MAX_PER_POLL) {
        queued.add(url);
        toFetch.push(url);
      }
    };
    // -----------------------------------------------------------------
    // 最優先種別（警報・海上警報・土砂・洪水・火山など）は全件を先に
    // 取得する。詳細が数ポーリングに分かれて到着すると、現象一覧の
    // 有無で本文が変わり、内容不変でも更新遷移になってしまうため。
    // 残りは種別間でラウンドロビンし、本文のない forecast/outlook/
    // marine 電文を何ポーリングも飢えさせないようにする。
    // -----------------------------------------------------------------
    for (const e of candidates) {
      if ((JMA_DETAIL_KIND_PRIORITY[e.kind] ?? 9) === 0) queueDetail(e);
    }
    const byKind = new Map<string, typeof candidates>();
    for (const e of candidates) {
      const list = byKind.get(e.kind) ?? [];
      list.push(e);
      byKind.set(e.kind, list);
    }
    const queues = [...byKind.values()];
    let progressed = true;
    while (progressed && toFetch.length < JMA_DETAIL_MAX_PER_POLL) {
      progressed = false;
      for (const queue of queues) {
        const e = queue.shift();
        if (!e) continue;
        progressed = true;
        queueDetail(e);
      }
    }
    // ------------------
    // 取得上限を超えた分でもキャッシュ済み詳細は適用する。
    // ------------------
    for (const e of candidates) {
      const url = e.metadata!.telegramUrl as string;
      if (!details.has(url)) {
        const cached = jmaDetailCacheGet(url);
        if (cached) details.set(url, cached);
      }
    }
    await mapLimit(toFetch, JMA_DETAIL_CONCURRENCY, async url => {
      try {
        const {body} = await fetchText(ctx, url, {}, 10_000);
        const detail = parseJmaDetail(body);
        jmaDetailCacheSet(url, detail);
        details.set(url, detail);
      } catch {
        /*
         * ------------------
         * 今回のポーリングは見出しのみのイベント。次回再試行
         * ------------------
         */
      }
    });
    const detailParts = [...details.entries()].map(
      ([url, detail]) =>
        `<!-- atlas-jma-detail:${url} -->\n${JSON.stringify(detail)}`,
    );
    // --------------------------------------------------------------
    // 津波電文（VTSE41/42・VTSE51/53）の詳細XML。予報区ごとの
    // 警報レベル・予想高さ・到達時刻と、新電文の市町村名・補足
    // 説明は Atom 見出しに無いため詳細文書から読む。津波電文は
    // 件数が少ないので上限は小さく保ち、失敗しても見出しのみで
    // イベント化する（次回ポーリングで再試行）。
    // --------------------------------------------------------------
    const tsunamiDetails = new Map<string, TsunamiDetail>();
    const tsunamiToFetch: string[] = [];
    for (const e of events) {
      if (e.kind !== 'tsunami') continue;
      const code = e.metadata?.code;
      if (
        code !== 'VTSE41' &&
        code !== 'VTSE42' &&
        code !== 'VTSE51' &&
        code !== 'VTSE53'
      ) {
        continue;
      }
      const url = e.metadata?.telegramUrl;
      if (
        typeof url !== 'string' ||
        !url.startsWith('https://www.data.jma.go.jp/') ||
        tsunamiDetails.has(url) ||
        tsunamiToFetch.includes(url)
      ) {
        continue;
      }
      const cached = tsunamiDetailCacheGet(url);
      if (cached) tsunamiDetails.set(url, cached);
      else if (tsunamiToFetch.length < 20) tsunamiToFetch.push(url);
    }
    await mapLimit(tsunamiToFetch, JMA_DETAIL_CONCURRENCY, async url => {
      try {
        const {body} = await fetchText(ctx, url, {}, 10_000);
        const detail = parseTsunamiDetail(body);
        tsunamiDetailCacheSet(url, detail);
        tsunamiDetails.set(url, detail);
      } catch {
        /*
         * ------------------
         * 今回のポーリングは見出しのみのイベント。次回再試行
         * ------------------
         */
      }
    });
    const tsunamiParts = [...tsunamiDetails.entries()].map(
      ([url, detail]) =>
        `<!-- atlas-jma-tsunami:${url} -->\n${JSON.stringify(detail)}`,
    );
    return {
      body: [feedRaw, ...detailParts, ...tsunamiParts].join('\n'),
      contentType: 'application/atom+xml',
    };
  },
  parse(raw) {
    // ------------------
    // 津波詳細マーカーを先に切り離し、残りを従来どおり処理する。
    // ------------------
    const tsunamiDetails = new Map<string, TsunamiDetail>();
    const tsunamiChunks = raw.split(/<!-- atlas-jma-tsunami:(\S+) -->\n?/);
    const rawWithoutTsunami = tsunamiChunks[0]!;
    for (let i = 1; i + 1 < tsunamiChunks.length; i += 2) {
      try {
        const detail = validateTsunamiDetail(
          JSON.parse(tsunamiChunks[i + 1]!.split('\n')[0]!),
        );
        if (detail) tsunamiDetails.set(tsunamiChunks[i]!, detail);
      } catch {
        /*
         * ------------------
         * 不正な形式の summary。見出しのみ
         * ------------------
         */
      }
    }
    const details = new Map<string, JmaDetail>();
    const chunks = rawWithoutTsunami.split(
      /<!-- atlas-jma-detail:(\S+) -->\n?/,
    );
    const feedRaw = chunks[0]!;
    for (let i = 1; i + 1 < chunks.length; i += 2) {
      try {
        const detail = validateJmaDetail(
          JSON.parse(chunks[i + 1]!.split('\n')[0]!),
        );
        if (detail) details.set(chunks[i]!, detail);
      } catch {
        /*
         * ------------------
         * 不正な形式の summary。見出しのみ
         * ------------------
         */
      }
    }
    let out: EventInput[];
    if (!feedRaw.includes('<!-- atlas-feed:')) {
      // ------------------
      // マーカーなし＝素の eqvol フィード（旧生ペイロード／fixture）。
      // ------------------
      out = parseJmaXmlFeed(feedRaw, 'eqvol');
    } else {
      out = [];
      const feedChunks = feedRaw.split(/<!-- atlas-feed:(\w+) -->\n?/);
      for (let i = 1; i + 1 < feedChunks.length; i += 2) {
        out.push(...parseJmaXmlFeed(feedChunks[i + 1]!, feedChunks[i]!));
      }
      // ------------------
      // 同じ系列が複数フィードに出ても最新電文1件に集約する。
      // ------------------
      out = collapseJmaSetSeries(out);
    }
    // --------------------------------------------------------------
    // フィード跨ぎで新旧両形式が届いた場合も、同一 externalId
    // （正規形 URL）では新電文（b）を優先して1件に絞る。
    // --------------------------------------------------------------
    const tsunamiByExternalId = new Map<string, number>();
    const deduped: EventInput[] = [];
    for (const e of out) {
      const code = e.metadata?.code;
      const isPair =
        e.kind === 'tsunami' &&
        typeof e.externalId === 'string' &&
        (code === 'VTSE41' ||
          code === 'VTSE42' ||
          code === 'VTSE51' ||
          code === 'VTSE53');
      if (!isPair) {
        deduped.push(e);
        continue;
      }
      const index = tsunamiByExternalId.get(e.externalId as string);
      if (index === undefined) {
        tsunamiByExternalId.set(e.externalId as string, deduped.length);
        deduped.push(e);
      } else if (
        isNewTsunamiTelegramCode(code as string) &&
        !isNewTsunamiTelegramCode(deduped[index]!.metadata?.code as string)
      ) {
        deduped[index] = e;
      }
    }
    out = deduped;
    if (!details.size && !tsunamiDetails.size) return out;
    return out.map(e => {
      const url = e.metadata?.telegramUrl;
      const detail = typeof url === 'string' ? details.get(url) : undefined;
      const withDetail = detail ? applyJmaDetail(e, detail) : e;
      const tsunamiDetail =
        typeof url === 'string' ? tsunamiDetails.get(url) : undefined;
      return tsunamiDetail
        ? applyTsunamiDetail(withDetail, tsunamiDetail)
        : withDetail;
    });
  },
});
