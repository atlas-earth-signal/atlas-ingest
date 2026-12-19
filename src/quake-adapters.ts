import {
  formatJstDateTime,
  localizeBmkgPotensi,
  localizeBmkgRegion,
  localizeChineseText,
  localizePlaceName,
  localizeQuakeTitle,
  localizeTsunamiText,
  localizeTsunamiTitle,
  TSUNAMI_CATEGORY_JA,
} from '@atlas-earth-signal/earth-signal-core';
import type {EventInput, Kind} from '@atlas-earth-signal/earth-signal-core';
import {
  fetchText,
  num,
  str,
  epochToIso,
  normalizeJstTimestamp,
  parseJson,
  SourceFormatError,
} from './adapter.ts';
import type {SourceAdapter} from './adapter.ts';
import {
  localizationMeta,
  markDeepFetch,
  quakeBodyJa,
  shouldDeepFetch,
} from './events.ts';
import {
  arr,
  capText,
  depthOrNull,
  isoOrNull,
  latitudeOrNull,
  longitudeOrNull,
  magnitudeOrNull,
  mapLimit,
  obj,
  PREFECTURE_NAMES,
  xmlTagText,
} from './shared.ts';
import type {Obj} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 地震・津波系アダプタ（P2P、Wolfx、GDACS、USGS、EMSC、BMKG、
 * CWA、PTWC）。海外ソースは正規化時点で日本語化し、原文は
 * metadata に保持する。
 * ------------------------------------------------------------------
 */

/*
 * ------------------
 * P2P地震情報
 * ------------------
 */
const P2P_KIND: Record<number, Kind> = {
  551: 'quake',
  552: 'tsunami',
  554: 'eew',
  556: 'eew',
  9611: 'userquake',
};
const P2P_TITLE: Record<number, string> = {
  551: '地震情報',
  552: '津波情報',
  554: '緊急地震速報',
  556: '緊急地震速報',
  9611: 'ユーザー地震感知情報',
};

/**
 * ------------------------------------------------------------------
 * P2Pの震度コード（10..70）と国内津波区分。pointsは観測点ごとの
 * 震度（addrは市区町村名、isArea=trueの場合は気象庁の震度観測
 * 地域名）であり、震度分布図とembedの各地震度表示の正本になる。
 * 捏造を避けるため、未知コードは落として保持しない。
 * ------------------------------------------------------------------
 */
const P2P_SCALE_LABEL: Record<number, string> = {
  10: '1',
  20: '2',
  30: '3',
  40: '4',
  45: '5弱',
  50: '5強',
  55: '6弱',
  60: '6強',
  70: '7',
};
const P2P_TSUNAMI_STATUS: Record<string, string> = {
  None: 'none',
  Unknown: 'unknown',
  Checking: 'checking',
  NonEffective: 'non-effective',
  Watch: 'watch',
  Warning: 'warning',
};
/**
 * ------------------
 * P2P地震情報の津波状態コードに対する日本語表示。公式用語を保つ。
 * ------------------
 */
export const P2P_TSUNAMI_LABEL_JA: Readonly<Record<string, string>> =
  Object.freeze({
    none: '心配なし',
    unknown: '不明',
    checking: '調査中',
    'non-effective': '若干の海面変動',
    watch: '津波注意報',
    warning: '津波警報',
  });

function p2pIntensityPoints(it: Obj): {
  pref: string;
  addr: string;
  scale: number;
  isArea: boolean;
}[] {
  const out: {pref: string; addr: string; scale: number; isArea: boolean}[] =
    [];
  for (const rawPoint of arr(it.points).slice(0, 2000)) {
    const point = obj(rawPoint);
    const pref = str(point.pref);
    const addr = str(point.addr);
    const scale = num(point.scale);
    if (!pref || !addr || scale === null || !(scale in P2P_SCALE_LABEL))
      continue;
    out.push({
      pref: capText(pref, 100),
      addr: capText(addr, 100),
      scale,
      isArea: point.isArea === true,
    });
  }
  return out;
}

/**
 * ------------------
 * P2P地震情報（気象庁再配信）のアダプタ。地震・津波・感知情報を扱う。
 * ------------------
 */
export const p2pAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'p2p',
  pollIntervalSec: 30,
  requiresCredential: false,
  async fetch(ctx) {
    // ------------------
    // P2P API は1要求につきコード1件のみ受け付ける。各々取得して統合する。
    // 地震（551）は深掘り時に100件まで取り、過去分を補完する。
    // ------------------
    const deep = shouldDeepFetch('p2p', ctx.now);
    // ------------------
    // 4コードを並行取得する。1件の失敗で全体を落とし、部分集合を現在集合と誤読しない。
    // ------------------
    const batches = await mapLimit([551, 552, 556, 9611], 4, async code => {
      const limit = code === 551 && deep ? 100 : 5;
      const {body} = await fetchText(
        ctx,
        `https://api.p2pquake.net/v2/history?codes=${code}&limit=${limit}`,
      );
      const parsed = parseJson(body);
      if (!Array.isArray(parsed)) {
        throw new SourceFormatError(
          `P2P地震情報 履歴${code}の応答形式を認識できませんでした（配列ではありません）`,
        );
      }
      return parsed.slice(0, limit);
    });
    const items = batches.flat();
    if (deep) markDeepFetch('p2p', ctx.now);
    return {body: JSON.stringify(items), contentType: 'application/json'};
  },
  parse(raw) {
    const parsed = parseJson(raw);
    if (!Array.isArray(parsed)) {
      throw new SourceFormatError(
        'P2P地震情報 履歴の応答形式を認識できませんでした（配列ではありません）',
      );
    }
    return parsed.slice(0, 500).flatMap(rawItem => {
      const it = obj(rawItem);
      const code = num(it.code);
      // ------------------
      // 未知コードを地震として捏造しない。
      // ------------------
      if (code === null || !(code in P2P_KIND)) return [];
      const eq = obj(it.earthquake);
      const hypo = obj(eq.hypocenter);
      const region = str(hypo.name);
      /* ------------------
         p2pの-1は「不明」のセンチネル（震度速報段階の
         magnitude/depth/maxScale）。実値として保存すると
         インシデント照合のマグニチュード帯や表示が壊れるため
         nullへ倒す。
         ------------------ */
      const magnitudeRaw = num(hypo.magnitude);
      const magnitude =
        magnitudeRaw !== null && magnitudeRaw <= -1
          ? null
          : magnitudeOrNull(magnitudeRaw);
      const depthRaw = num(hypo.depth);
      const maxScaleRaw = num(eq.maxScale);
      const label = P2P_TITLE[code] ?? '地震情報';
      const count = num(it.count);
      const parts = [
        label,
        region,
        magnitude !== null && code !== 9611 ? `M${magnitude}` : null,
        code === 9611 && count !== null && count >= 0
          ? `${Math.trunc(count)}件の感知`
          : null,
      ].filter(Boolean);
      const issue = obj(it.issue);
      const kind = P2P_KIND[code] ?? 'quake';
      const intensityPoints = kind === 'quake' ? p2pIntensityPoints(it) : [];
      const tsunamiStatus =
        P2P_TSUNAMI_STATUS[str(eq.domesticTsunami) ?? ''] ?? null;
      const maxScaleLabel = P2P_SCALE_LABEL[num(eq.maxScale) ?? -1] ?? null;
      const bodyParts =
        kind === 'quake'
          ? [
              region ? `震源地は${region}です。` : null,
              maxScaleLabel ? `最大震度は${maxScaleLabel}です。` : null,
              tsunamiStatus === 'none'
                ? 'この地震による津波の心配はありません。'
                : tsunamiStatus === 'checking'
                  ? '津波の有無は調査中です。'
                  : tsunamiStatus === 'non-effective'
                    ? '若干の海面変動が予想されますが、被害の心配はありません。'
                    : tsunamiStatus === 'watch' || tsunamiStatus === 'warning'
                      ? `${P2P_TSUNAMI_LABEL_JA[tsunamiStatus]}が発表されています。沿岸部や川沿いから離れてください。`
                      : null,
            ].filter(Boolean)
          : [];
      return [
        {
          sourceId: 'p2p',
          externalId: str(it.id),
          kind,
          title: parts.join(' '),
          body: bodyParts.length ? bodyParts.join('') : null,
          region,
          magnitude,
          depthKm:
            depthRaw !== null && depthRaw < 0 ? null : depthOrNull(depthRaw),
          latitude: latitudeOrNull(num(hypo.latitude)),
          longitude: longitudeOrNull(num(hypo.longitude)),
          // ------------------
          // 発生時刻はearthquake.time（it.timeは発表時刻）。
          // ------------------
          occurredAt: normalizeJstTimestamp(
            str(eq.time) ?? str(eq.originTime) ?? str(it.time),
          ),
          metadata: {
            code,
            maxScale:
              maxScaleRaw !== null && maxScaleRaw > 0 ? maxScaleRaw : null,
            // ------------------
            // 観測点別震度と津波区分（分布図・embed・公開DTO用）。
            // ------------------
            ...(intensityPoints.length ? {intensityPoints} : {}),
            ...(tsunamiStatus ? {tsunamiStatus} : {}),
            // --------------------------------------------------------
            // JMA 中継段階（ScalePrompt/Destination/DetailScale/…）は
            // 全て暫定値。EEW は最終フラグを持つことがある。
            // --------------------------------------------------------
            issueType: str(issue.type),
            reviewStatus:
              kind === 'userquake'
                ? null
                : it.isFinal === true
                  ? 'final'
                  : 'preliminary',
            sourceUpdatedAt: normalizeJstTimestamp(
              str(issue.time) ?? str(it.time),
            ),
          },
        } satisfies EventInput,
      ];
    });
  },
});

/*
 * ------------------
 * Wolfx EEW（HTTP。WS はパーサを共有）
 * ------------------
 */
export function parseWolfx(raw: string, sourceId: string): EventInput[] {
  const it = obj(parseJson(raw));
  if (!it.EventID && !it.Title) return [];
  const rawRegion = str(it.Hypocenter);
  const rawTitle = str(it.Title);
  const magnitude = magnitudeOrNull(num(it.Magunitude) ?? num(it.Magnitude));
  // ------------------------------------------------------------------
  // JMA 中継。Title/Hypocenter は既に日本語。非日本語版が来た場合
  // のみローカライズし、原文は metadata に保持する。
  // ------------------------------------------------------------------
  const regionLoc = rawRegion ? localizePlaceName(rawRegion) : null;
  const titleLoc = rawTitle ? localizeQuakeTitle(rawTitle) : null;
  const region = regionLoc?.text ?? null;
  const depthKm = depthOrNull(num(it.Depth));
  const maxIntensity =
    str(it.MaxIntensity) ??
    (typeof it.MaxIntensity === 'number' ? String(it.MaxIntensity) : null);
  /* ------------------
     WarnAreaは細分区域ごとの予想震度（Shindo1=上限、Shindo2=下限
     または不明）と到達予想時刻（Time）、警報/予報の別（Type）を
     持つ。従来はChiiki名だけを残し震度を捨てていたため、wolfx
     経路では予想震度分布を描けなかった。警報対象区域のみが載る
     ため、予報級（警報基準未満）では空になる点は変わらない
     （分布の正本はdmdss電文のForecast側）。
     ------------------ */
  const scaleCodeOf = (v: unknown): number | null => {
    const label = str(v) ?? (typeof v === 'number' ? String(v) : null);
    if (!label) return null;
    const table: Record<string, number> = {
      '1': 10,
      '2': 20,
      '3': 30,
      '4': 40,
      '5弱': 45,
      '5-': 45,
      '5強': 50,
      '5+': 50,
      '6弱': 55,
      '6-': 55,
      '6強': 60,
      '6+': 60,
      '7': 70,
    };
    return table[label.trim()] ?? null;
  };
  const prefOfArea = (name: string): string =>
    PREFECTURE_NAMES.find(
      pref =>
        name.startsWith(pref) ||
        name.startsWith(pref.replace(/(県|府|都)$/, '')),
    ) ?? '';
  const areaScales: {
    pref: string;
    name: string;
    scale: number;
    scaleTo: number | null;
    lgFrom: null;
    lgTo: null;
  }[] = [];
  const areaArrivals: {pref: string; arrivalTime: string}[] = [];
  const warnAreaNames: string[] = [];
  let warnTypeSeen = false;
  for (const rawArea of arr(it.WarnArea).slice(0, 200)) {
    const area = obj(rawArea);
    const name = str(area.Chiiki) ?? str(area.Name) ?? str(rawArea);
    if (!name) continue;
    const capped = capText(name, 100);
    warnAreaNames.push(capped);
    if ((str(area.Type) ?? '').includes('警報')) warnTypeSeen = true;
    const upper = scaleCodeOf(area.Shindo1);
    const lower = scaleCodeOf(area.Shindo2);
    /* ------------------
       Shindo1が上限・Shindo2が下限で、下限は「不明」がありうる。
       下限不明の区域を上限値の「程度以上」（scaleTo=99）として
       出すと予想を過大に伝えるため、震度分布には載せない
       （警報対象地域としては warnAreas に残る）。
       ------------------ */
    if (lower !== null) {
      areaScales.push({
        pref: prefOfArea(capped),
        name: capped,
        scale: lower,
        scaleTo: upper !== null && upper >= lower ? upper : null,
        lgFrom: null,
        lgTo: null,
      });
    }
    const arrival = normalizeJstTimestamp(str(area.Time));
    if (arrival) {
      areaArrivals.push({pref: prefOfArea(capped), arrivalTime: arrival});
    }
  }
  const warnAreas = [
    ...new Set(warnAreaNames.map(name => prefOfArea(name) || name)),
  ];
  const bodyParts = [
    region
      ? `${region}を震源とする地震の緊急地震速報です。`
      : '緊急地震速報です。',
    maxIntensity ? `予想最大震度は${maxIntensity}です。` : null,
    magnitude !== null
      ? `地震の規模はM${magnitude.toFixed(1)}と推定されています。`
      : null,
    depthKm !== null ? `震源の深さは約${Math.round(depthKm)}kmです。` : null,
    warnAreas.length ? `警報の対象地域は${warnAreas.join('、')}です。` : null,
    it.isFinal === true ? '最終報です。' : null,
    it.isCancel === true ? 'この速報は取り消されました。' : null,
  ].filter(Boolean);
  return [
    {
      sourceId,
      externalId: str(it.EventID) ?? 'wolfx-eew',
      kind: 'eew',
      title: titleLoc?.text ?? `緊急地震速報 ${region ?? ''}`.trim(),
      body: bodyParts.join(''),
      region,
      magnitude,
      depthKm,
      latitude: latitudeOrNull(num(it.Latitude)),
      longitude: longitudeOrNull(num(it.Longitude)),
      occurredAt: normalizeJstTimestamp(str(it.OriginTime)),
      metadata: {
        maxIntensity: maxIntensity ? capText(maxIntensity, 20) : null,
        estScale: scaleCodeOf(it.MaxIntensity),
        isFinal: it.isFinal === true,
        isWarn: it.isWarn === true || warnTypeSeen,
        isCancel: it.isCancel === true,
        serial:
          num(it.Serial) ??
          (str(it.Serial) && Number.isInteger(Number(str(it.Serial)))
            ? Number(str(it.Serial))
            : null),
        warnAreas,
        ...(areaScales.length ? {areaScales} : {}),
        ...(areaArrivals.length ? {areaArrivals} : {}),
        reviewStatus: it.isFinal === true ? 'final' : 'preliminary',
        sourceUpdatedAt: normalizeJstTimestamp(str(it.AnnouncedTime)),
        announcedAt: normalizeJstTimestamp(str(it.AnnouncedTime)),
        ...localizationMeta({title: rawTitle, region: rawRegion}, [
          regionLoc,
          titleLoc,
        ]),
      },
    },
  ];
}

/**
 * ------------------
 * Wolfx 経由の緊急地震速報（HTTP取得）アダプタ。
 * ------------------
 */
export const wolfxHttpAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'wolfx-http',
  pollIntervalSec: 30,
  requiresCredential: false,
  fetch: ctx => fetchText(ctx, 'https://api.wolfx.jp/jma_eew.json'),
  parse: raw => parseWolfx(raw, 'wolfx-http'),
});

/*
 * ------------------
 * GDACS（世界災害警報）
 * ------------------
 */
/**
 * -----------------------------------------------------------------
 * GDACS RSS。Green/Orange/Red 警報レベル付きの自動複合災害影響
 * 推定（EQ/TC/FL/VO/DR/WF）。データは出典明記で無料。推定は自動で
 * 未審査であり、公式警報の代替にしてはならない。本文は日本語
 * テンプレートとして再構築し、英語原文は metadata に残す。
 * -----------------------------------------------------------------
 */
const GDACS_TYPE_JA: Record<string, string> = {
  EQ: '地震',
  TC: '熱帯低気圧',
  FL: '洪水',
  VO: '火山噴火',
  DR: '干ばつ',
  WF: '山火事',
  TS: '津波',
};
const GDACS_LEVEL_JA: Record<string, string> = {
  Green: '緑・低',
  Orange: '橙・中',
  Red: '赤・高',
};
const GDACS_LEVEL_DESC_JA: Record<string, string> = {
  Green: '緑（影響は小さい）',
  Orange: '橙（中程度の影響が見込まれる）',
  Red: '赤（大きな影響が見込まれる）',
};

/**
 * ------------------
 * 固定の GDACS 重大度表現をローカライズする。不明なテキストは保持する。
 * ------------------
 */
function gdacsSeverityJa(text: string): string {
  return text
    .replace(
      /Tropical Storm \(maximum wind speed of ([\d.]+) km\/h\)/,
      '熱帯暴風雨（最大風速 $1 km/h）',
    )
    .replace(
      /Tropical Depression \(maximum wind speed of ([\d.]+) km\/h\)/,
      '熱帯低気圧（最大風速 $1 km/h）',
    )
    .replace(
      /Earthquake magnitude ([\d.]+)M, depth ([\d.]+)km/,
      '地震の規模 M$1、深さ $2km',
    )
    .replace(/maximum wind speed of ([\d.]+) km\/h/, '最大風速 $1 km/h');
}

/**
 * ------------------
 * GDACS 世界災害警報のアダプタ。自動推定である旨を本文に明記する。
 * ------------------
 */
export const gdacsAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'gdacs',
  pollIntervalSec: 600,
  requiresCredential: false,
  fetch: ctx => fetchText(ctx, 'https://www.gdacs.org/xml/rss.xml'),
  parse(raw) {
    if (!raw.includes('<item')) {
      throw new SourceFormatError(
        'GDACS RSS に項目がありませんでした（形式変更の疑いがあります）',
      );
    }
    const out: EventInput[] = [];
    for (const m of [...raw.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(
      0,
      500,
    )) {
      const block = m[1]!;
      const rawTitle = xmlTagText(block, 'title');
      const eventType = xmlTagText(block, 'gdacs:eventtype');
      const eventId = xmlTagText(block, 'gdacs:eventid');
      if (!rawTitle || !eventType || !eventId) continue;
      const levelRaw = xmlTagText(block, 'gdacs:alertlevel') ?? 'Green';
      const level = ['Green', 'Orange', 'Red'].includes(levelRaw)
        ? levelRaw
        : 'Green';
      const countryRaw = xmlTagText(block, 'gdacs:country');
      const countryLoc = countryRaw ? localizePlaceName(countryRaw) : null;
      const country = countryLoc?.text ?? null;
      const typeJa = GDACS_TYPE_JA[eventType] ?? '災害';
      const fromDate = xmlTagText(block, 'gdacs:fromdate');
      const toDate = xmlTagText(block, 'gdacs:todate');
      const severityText = xmlTagText(block, 'gdacs:severity');
      const bodyLines = [
        `警戒レベル：${GDACS_LEVEL_DESC_JA[level] ?? level}`,
        country ? `対象国・地域：${country}` : null,
        severityText ? `規模・影響：${gdacsSeverityJa(severityText)}` : null,
        'GDACSの自動推定です。公式発表の代替ではありません。',
      ].filter(Boolean);
      // ------------------
      // 地震警報は規模を構造化し、地震報との同一現象照合に
      // 使えるようにする（本文の自動推定文から読む）。
      // ------------------
      const gdacsMagnitude =
        eventType === 'EQ'
          ? magnitudeOrNull(
              num(
                (severityText ?? rawTitle).match(
                  /magnitude\s*([\d.]+)\s*M/i,
                )?.[1],
              ),
            )
          : null;
      out.push({
        sourceId: 'gdacs',
        externalId: `gdacs:${capText(eventType, 20)}:${capText(eventId, 100)}`,
        kind: 'global-alert',
        magnitude: gdacsMagnitude,
        title:
          `世界災害警報 ${typeJa}${country ? ` ${country}` : ''}` +
          `【警戒レベル ${GDACS_LEVEL_JA[level] ?? level}】`,
        body: bodyLines.join('\n'),
        region: country,
        severity:
          level === 'Red' ? 'critical' : level === 'Orange' ? 'high' : 'low',
        latitude: latitudeOrNull(num(xmlTagText(block, 'geo:lat'))),
        longitude: longitudeOrNull(num(xmlTagText(block, 'geo:long'))),
        // ------------------
        // 不正な日付で RangeError を投げず、その項目だけ時刻なしにする。
        // ------------------
        occurredAt:
          isoOrNull(fromDate) ?? isoOrNull(xmlTagText(block, 'pubDate')),
        expiresAt: isoOrNull(toDate)
          ? new Date(Date.parse(toDate!) + 3 * 86400_000).toISOString()
          : null,
        metadata: {
          eventType,
          alertLevel: level,
          episodeId: xmlTagText(block, 'gdacs:episodeid'),
          url: xmlTagText(block, 'link'),
          // ------------------
          // GDACS の影響推定は自動で未審査である。
          // ------------------
          reviewStatus: 'preliminary',
          sourceUpdatedAt: isoOrNull(xmlTagText(block, 'pubDate')),
          ...localizationMeta(
            {
              title: rawTitle,
              country: countryRaw,
              description: xmlTagText(block, 'description'),
            },
            [countryLoc],
          ),
        },
      });
    }
    return out;
  },
});

/*
 * ------------------
 * GeoJSON 海外地震（USGS / EMSC）
 * ------------------
 */
/**
 * ------------------------------------------------------------------
 * USGS フィーチャは properties.title/place を持つ
 * （"M 4.6 - 247 km SSW of Cilacap, Indonesia"）。EMSC FDSN
 * フィーチャは代わりに properties.flynn_region
 * （"SOUTH OF JAVA, INDONESIA"）、ISO 時刻、負の深さ座標を持つ。
 * どちらも日本語のタイトル／地域へ正規化する。
 * ------------------------------------------------------------------
 */
function parseGeoJson(raw: string, sourceId: string): EventInput[] {
  const data = obj(parseJson(raw));
  if (data.features !== undefined && !Array.isArray(data.features)) {
    throw new SourceFormatError(
      `${sourceId} の応答形式を認識できませんでした（features が配列ではありません）`,
    );
  }
  return arr(data.features)
    .slice(0, 1000)
    .map(rawFeature => {
      const ft = obj(rawFeature);
      const p = obj(ft.properties);
      const coords = arr(obj(ft.geometry).coordinates);
      const rawPlace = str(p.place) ?? str(p.flynn_region);
      const rawTitle = str(p.title);
      const magnitude = magnitudeOrNull(num(p.mag));
      const depthRaw = num(p.depth) ?? num(coords[2]);
      const depthKm = depthOrNull(
        depthRaw !== null ? Math.abs(depthRaw) : null,
      );
      const placeLoc = rawPlace ? localizePlaceName(rawPlace) : null;
      const titleLoc = rawTitle ? localizeQuakeTitle(rawTitle) : null;
      const region = placeLoc?.text ?? null;
      // -------------------------------------------------------------
      // USGS は審査段階を明示する（automatic = 機械解、reviewed =
      // 分析者審査済み）。EMSC FDSN フィーチャは明示しないため、
      // そのステータスは推測せず不明のままにする。
      // -------------------------------------------------------------
      const sourceStatus = str(p.status);
      const reviewStatus =
        sourceId === 'usgs'
          ? sourceStatus === 'reviewed'
            ? 'reviewed'
            : sourceStatus === 'automatic'
              ? 'preliminary'
              : null
          : null;
      const sourceUpdatedAt = epochToIso(p.updated) ?? epochToIso(p.lastupdate);
      return {
        sourceId,
        externalId: str(ft.id) ?? str(p.unid) ?? rawTitle ?? rawPlace,
        kind: 'quake' as Kind,
        title:
          titleLoc?.text ??
          (magnitude !== null && region
            ? `M${magnitude} ${region}`
            : (region ?? '地震情報')),
        body: quakeBodyJa(region, depthKm),
        region,
        magnitude,
        depthKm,
        latitude: latitudeOrNull(num(coords[1]) ?? num(p.lat)),
        longitude: longitudeOrNull(num(coords[0]) ?? num(p.lon)),
        occurredAt: epochToIso(p.time),
        metadata: {
          mmi:
            num(p.mmi) !== null && num(p.mmi)! >= 0 && num(p.mmi)! <= 12
              ? num(p.mmi)
              : null,
          url: str(p.url),
          magType: str(p.magType) ?? str(p.magtype),
          tsunami: num(p.tsunami),
          reviewStatus,
          sourceStatus,
          sourceUpdatedAt,
          // ------------------
          // 存在する場合の EMSC 寄与機関（審査フラグではない）。
          // ------------------
          auth: str(p.auth),
          ...localizationMeta({title: rawTitle, place: rawPlace}, [
            placeLoc,
            titleLoc,
          ]),
        },
      } satisfies EventInput;
    });
}

/**
 * ------------------
 * 米国地質調査所（USGS）地震情報のアダプタ。地名は日本語化する。
 * ------------------
 */
export const usgsAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'usgs',
  pollIntervalSec: 60,
  requiresCredential: false,
  // ------------------
  // 深掘り時は過去1週間分を取り、欠けた過去地震を補完する。
  // ------------------
  async fetch(ctx) {
    const deep = shouldDeepFetch('usgs', ctx.now);
    const span = deep ? '4.5_week' : '4.5_day';
    const result = await fetchText(
      ctx,
      `https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/${span}.geojson`,
    );
    if (deep) markDeepFetch('usgs', ctx.now);
    return result;
  },
  parse: raw => parseGeoJson(raw, 'usgs'),
});

/**
 * ------------------
 * 欧州地中海地震センター（EMSC）地震情報のアダプタ。
 * ------------------
 */
export const emscAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'emsc',
  pollIntervalSec: 60,
  requiresCredential: false,
  // ------------------
  // 深掘り時は100件まで取り、欠けた過去地震を補完する。
  // ------------------
  async fetch(ctx) {
    const deep = shouldDeepFetch('emsc', ctx.now);
    const limit = deep ? 100 : 10;
    const result = await fetchText(
      ctx,
      `https://www.seismicportal.eu/fdsnws/event/1/query?format=json&limit=${limit}&minmag=4.5`,
    );
    if (deep) markDeepFetch('emsc', ctx.now);
    return result;
  },
  parse: raw => parseGeoJson(raw, 'emsc'),
});

/*
 * ------------------
 * BMKG（インドネシア）
 * ------------------
 */
export const bmkgAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'bmkg',
  pollIntervalSec: 60,
  requiresCredential: false,
  fetch: ctx =>
    fetchText(ctx, 'https://data.bmkg.go.id/DataMKG/TEWS/gempaterkini.json'),
  parse(raw) {
    const gems = arr(obj(obj(parseJson(raw)).Infogempa).gempa);
    return gems.slice(0, 500).map(rawGem => {
      const g = obj(rawGem);
      const rawRegion = str(g.Wilayah);
      const rawPotensi = str(g.Potensi);
      const magnitude = magnitudeOrNull(num(g.Magnitude));
      const regionLoc = rawRegion ? localizeBmkgRegion(rawRegion) : null;
      const potensiLoc = rawPotensi ? localizeBmkgPotensi(rawPotensi) : null;
      const region = regionLoc?.text ?? null;
      // -------------------------------------------------------------
      // Coordinates の "lat,lon" が正。Lintang/Bujur は num() が
      // 解析できない LU/LS（N/S）と BT/BB（E/W）接尾辞を持つ。
      // -------------------------------------------------------------
      const coords = (str(g.Coordinates) ?? '').split(',').map(v => num(v));
      const depthKm = depthOrNull(num(g.Kedalaman));
      return {
        sourceId: 'bmkg',
        externalId: `bmkg-${str(g.DateTime) ?? 'x'}-${rawRegion ?? 'x'}`,
        kind: 'quake' as Kind,
        title: `M${magnitude ?? '?'} ${region ?? ''}`.trim(),
        body: potensiLoc?.text ?? quakeBodyJa(region, depthKm),
        region,
        magnitude,
        depthKm,
        latitude: latitudeOrNull(coords[0]),
        longitude: longitudeOrNull(coords[1]),
        occurredAt: isoOrNull(str(g.DateTime)),
        metadata: {
          // ------------------
          // BMKG のリストには自動／審査済みの区別がない。
          // ------------------
          reviewStatus: null,
          ...localizationMeta(
            {
              wilayah: rawRegion,
              potensi: rawPotensi,
              dirasakan: str(g.Dirasakan),
            },
            [regionLoc, potensiLoc],
          ),
        },
      } satisfies EventInput;
    });
  },
});

/*
 * ------------------
 * CWA（台湾、認証情報必須）
 * ------------------
 */
export const cwaAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'cwa',
  pollIntervalSec: 60,
  requiresCredential: true,
  credentialKey: 'ATLAS_CWA_API_KEY',
  async fetch(ctx) {
    const key = ctx.credentials.ATLAS_CWA_API_KEY;
    if (!key) {
      const err = new Error(
        'ATLAS_CWA_API_KEY が設定されていません（台湾 中央気象署のAPIキーを設定してください）',
      ) as Error & {status: number};
      err.status = 401;
      throw err;
    }
    // ------------------
    // 認証情報は Authorization ヘッダに入れ、URL には決して入れない。
    // ------------------
    return fetchText(
      ctx,
      'https://opendata.cwa.gov.tw/api/v1/rest/datastore/E-A0015-001',
      {Authorization: key},
    );
  },
  parse(raw) {
    const quakes = arr(obj(obj(parseJson(raw)).records).Earthquake);
    return quakes.slice(0, 500).map(rawQ => {
      const q = obj(rawQ);
      const info = obj(q.EarthquakeInfo);
      const epi = obj(info.Epicenter);
      const magnitude = magnitudeOrNull(
        num(obj(info.EarthquakeMagnitude).MagnitudeValue),
      );
      const rawRegion = str(epi.Location);
      const rawReport = str(q.ReportContent);
      const regionLoc = rawRegion ? localizeChineseText(rawRegion) : null;
      const reportLoc = rawReport ? localizeChineseText(rawReport) : null;
      const region = regionLoc?.text ?? null;
      const depthKm = depthOrNull(
        num(info.FocalDepth) ?? num(epi.Depth) ?? num(info.Depth),
      );
      // ------------------
      // OriginTime はオフセットなしの台湾現地時間（UTC+8）。
      // ------------------
      const origin = str(info.OriginTime);
      const occurredAt =
        origin && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(origin)
          ? isoOrNull(`${origin.replace(' ', 'T')}+08:00`)
          : isoOrNull(origin);
      return {
        sourceId: 'cwa',
        externalId: `cwa-${str(q.EarthquakeNo) ?? num(q.EarthquakeNo) ?? 'x'}`,
        kind: 'quake' as Kind,
        title: `M${magnitude ?? '?'} ${region ?? ''}`.trim(),
        body: reportLoc?.text ?? quakeBodyJa(region, depthKm),
        region,
        magnitude,
        depthKm,
        latitude: latitudeOrNull(num(epi.EpicenterLatitude)),
        longitude: longitudeOrNull(num(epi.EpicenterLongitude)),
        occurredAt,
        metadata: {
          // ----------------------------------------------------
          // CWA 報告には自動／審査済みの区別がない。報告種別と
          // マグニチュード尺度は原文のまま保持する。
          // ----------------------------------------------------
          reviewStatus: null,
          reportType: str(q.ReportType),
          magType: str(obj(info.EarthquakeMagnitude).MagnitudeType),
          ...localizationMeta({location: rawRegion, reportContent: rawReport}, [
            regionLoc,
            reportLoc,
          ]),
        },
      } satisfies EventInput;
    });
  },
});

/*
 * ------------------
 * PTWC Atom フィード
 * ------------------
 */
/**
 * ------------------------------------------------------------------
 * 実際の PTWC/NTWC Atom の形。フィードタイトルが速報カテゴリ
 * （"Tsunami Information Statement Number 1"）を持ち、各エントリ
 * タイトルは影響地（"45 miles E of Amchitka, Alaska"）で、summary
 * は Category / Bulletin Issue Time (UTC) / Preliminary Magnitude /
 * Affected Region / Note / Definition フィールドを持つ XHTML。
 * 本文はそれらフィールドから日本語で再構築する（UTC に JST を併記）。
 * 定型の英語 Definition は metadata.original にのみ保持する。
 * 不明な Note 文は原文のまま保持し、決して落とさない。
 * ------------------------------------------------------------------
 */
function stripXmlTags(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * ------------------
 * 太平洋津波警報センター（PTWC）のアダプタ。発表時刻と対象地域を保つ。
 * ------------------
 */
export const ptwcAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'ptwc',
  pollIntervalSec: 300,
  requiresCredential: false,
  fetch: ctx =>
    fetchText(ctx, 'https://www.tsunami.gov/events/xml/PAAQAtom.xml'),
  parse(raw) {
    if (!raw.includes('<feed') && !raw.includes('<entry')) {
      throw new SourceFormatError(
        'PTWC Atomフィードに項目がありませんでした（形式変更の疑いがあります）',
      );
    }
    const feedTitle = xmlTagText(raw.split('<entry>')[0] ?? '', 'title');
    const feedCategory = feedTitle ? localizeTsunamiTitle(feedTitle) : null;
    const out: EventInput[] = [];
    for (const m of [...raw.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(
      0,
      200,
    )) {
      const block = m[1]!;
      const rawTitle = xmlTagText(block, 'title');
      if (!rawTitle) continue;
      // ------------------
      // summary は XHTML。br を改行として残すため生の内側を読む。
      // ------------------
      const rawSummary =
        block.match(/<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/)?.[1] ?? null;
      const summaryText = rawSummary ? stripXmlTags(rawSummary) : '';
      const field = (label: string): string | null => {
        const hit = summaryText.match(
          new RegExp(`${label}:\\s*([^\\n]+)`, 'i'),
        );
        return hit ? hit[1]!.trim() : null;
      };
      const categoryRaw = field('Category');
      const categoryJa =
        (categoryRaw
          ? TSUNAMI_CATEGORY_JA[categoryRaw.toLowerCase()]
          : undefined) ??
        (feedCategory && feedCategory.text !== feedTitle
          ? feedCategory.text
          : null);
      const titleLoc = localizeTsunamiTitle(rawTitle);
      const isCategoryTitle =
        titleLoc.text !== rawTitle &&
        Object.values(TSUNAMI_CATEGORY_JA).some(ja =>
          titleLoc.text.startsWith(ja),
        );
      const regionRaw =
        field('Affected Region') ?? (isCategoryTitle ? null : rawTitle);
      const regionLoc = regionRaw ? localizePlaceName(regionRaw) : null;
      const region = regionLoc?.text ?? null;
      const title = isCategoryTitle
        ? titleLoc.text
        : `${categoryJa ?? '津波情報'}${region ? ` ${region}` : ''}`;
      const magnitudeRaw = field('Preliminary Magnitude');
      const magnitude = magnitudeOrNull(
        magnitudeRaw ? num(magnitudeRaw.match(/\d+(?:\.\d+)?/)?.[0]) : null,
      );
      const magType =
        magnitudeRaw?.match(/\(([A-Za-z][A-Za-z0-9]{0,9})\)/)?.[1] ?? null;
      const bulletinNumber = num(
        (feedTitle ?? '').match(
          /(?:Statement|Bulletin) Number\s+(\d+)/i,
        )?.[1] ??
          summaryText.match(/(?:Statement|Bulletin) Number\s+(\d+)/i)?.[1],
      );
      const isFinalBulletin = /final statement|final bulletin/i.test(
        summaryText,
      );
      // ------------------
      // 発生時刻があればそれを occurredAt にする。発表時刻の
      // ままだと国内津波報との照合窓（10分）から外れて別行に
      // 残っていた。
      // ------------------
      const originRaw = field('Origin Time') ?? field('Earthquake Origin Time');
      const originIso = originRaw
        ? isoOrNull(
            originRaw
              .replace(/^(\d{4})\.(\d{2})\.(\d{2})\s+/, '$1-$2-$3T')
              .replace(/\s*UTC$/, 'Z'),
          )
        : null;
      const issueRaw = field('Bulletin Issue Time');
      const issueIso = issueRaw
        ? isoOrNull(
            issueRaw
              .replace(/^(\d{4})\.(\d{2})\.(\d{2})\s+/, '$1-$2-$3T')
              .replace(/\s*UTC$/, 'Z'),
          )
        : null;
      const issueJst = formatJstDateTime(issueIso);
      const noteRaw = field('Note');
      const noteLoc = noteRaw
        ? localizeTsunamiText(noteRaw.replace(/^\*\s*/, ''))
        : null;
      const bodyLines = [
        categoryJa ? `区分：${categoryJa}` : null,
        issueRaw
          ? `発表時刻：${issueJst ?? issueRaw}${issueJst ? `（${issueRaw}）` : ''}`
          : null,
        magnitude !== null ? `暫定マグニチュード：${magnitudeRaw}` : null,
        region ? `対象地域：${region}` : null,
        noteLoc ? `注記：${noteLoc.text}` : null,
        // -----------------------------------------------------------------
        // 構造化フィールドが全くない場合は、生 XHTML を出すのではなく、
        // タグを除去した summary を既知のフレーズでローカライズして保持する。
        // -----------------------------------------------------------------
        !summaryText.includes('Category:') && summaryText
          ? localizeTsunamiText(summaryText).text
          : null,
      ].filter(Boolean);
      out.push({
        sourceId: 'ptwc',
        externalId: xmlTagText(block, 'id'),
        kind: 'tsunami',
        title,
        body: bodyLines.length ? bodyLines.join('\n') : null,
        region,
        magnitude,
        latitude: latitudeOrNull(num(xmlTagText(block, 'geo:lat'))),
        longitude: longitudeOrNull(num(xmlTagText(block, 'geo:long'))),
        occurredAt: originIso ?? isoOrNull(xmlTagText(block, 'updated')),
        metadata: {
          // ---------------------------------------------------
          // PTWC のマグニチュードは明示的に暫定値。最終声明が
          // 速報シリーズを閉じる。
          // ---------------------------------------------------
          reviewStatus: isFinalBulletin
            ? 'final'
            : magnitudeRaw
              ? 'preliminary'
              : null,
          bulletinNumber,
          magType,
          // ------------------
          // 区分から津波ステータスを持たせ、深刻度判定と表示が
          // 国内報と同じ語彙で扱えるようにする。
          // ------------------
          tsunamiStatus:
            categoryJa === '津波警報'
              ? 'warning'
              : categoryJa === '津波注意報'
                ? 'watch'
                : categoryJa === '津波監視情報'
                  ? 'checking'
                  : categoryJa === '津波警報解除' ||
                      /no tsunami (danger|threat)/i.test(summaryText)
                    ? 'none'
                    : categoryJa === '津波情報' || categoryJa === '津波最終報'
                      ? 'checking'
                      : null,
          sourceUpdatedAt: issueIso ?? isoOrNull(xmlTagText(block, 'updated')),
          ...localizationMeta(
            {feedTitle, title: rawTitle, summary: summaryText || rawSummary},
            [titleLoc, regionLoc, noteLoc],
          ),
        },
      });
    }
    return out;
  },
});
