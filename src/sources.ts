/**
 * ------------------------------------------------------------------
 * ソースカタログ。全27経路（＋dummy）の表示名、出典表示、カバー範囲
 * 注記の唯一の正本。利用側は内部 id を表示名として決して出しては
 * ならない。不明な id は中立的なラベルに解決する。
 *
 * publicVisibility は公開面での既定の可視性。opt-in ソース（再配布
 * 条件が制限されるもの）は有効化しても既定では internal_only で、
 * 運用者が ATLAS_PUBLIC_SOURCES に列挙した場合にのみ公開される。
 * ATLAS_INTERNAL_SOURCES は通常公開のソースを隠す。
 * docs/source-coverage.md を参照。
 * ------------------------------------------------------------------
 */
import type {Kind} from '@atlas-earth-signal/earth-signal-core';

/**
 * ----------------------------------------------------------------
 * Active-set の意味論。ソースは現在有効な項目の集合をリストとして
 * 公開するため、正常に読めたリストにない項目は終了している。
 * `kinds` は終了判定が触れてよい種別、`closure` は不在項目の遷移先
 * ステータス（resolved = 現象が終了、expired = スナップショットが
 * 置き換えられた）、`scope` は部分取得を判定する metadata.scopeKey
 * の単位を表す。null = 不在は何も証明しない（履歴ウィンドウ、電文
 * ストリーム、上限付きリスト、観測値）。そのようなイベントは明示的な
 * 解決報告か expiresAt でのみ閉じる。推測ではなく審査済みの判断と
 * するため、全ソースで宣言する。
 * ----------------------------------------------------------------
 */
export interface ActiveSetMeta {
  kinds: Kind[];
  closure: 'resolved' | 'expired';
  scope: string;
}

/**
 * ------------------
 * 電文ストリーム種別向けの陳腐化期限セーフティネット（store 参照）。
 * ------------------
 */
export interface StaleExpireMeta {
  kinds: Kind[];
  staleAfterSec: number;
}

/**
 * ------------------
 * ソースカタログ1件。表示名・出典・可視性・終了判定の正本である。
 * ------------------
 */
export interface SourceMeta {
  id: string;
  displayName: string;
  providerName: string | null;
  attribution: string | null;
  coverageNote: string | null;
  publicVisibility: 'public' | 'internal_only';
  /**
   * ------------------
   * implemented = アダプタあり、fixture = parse のみの足場、planned = 未着手
   * ------------------
   */
  implementation: 'implemented' | 'fixture' | 'planned';
  requiresCredential: boolean;
  activeSet: ActiveSetMeta | null;
  staleExpire: StaleExpireMeta[] | null;
}

function meta(
  id: string,
  displayName: string,
  providerName: string | null,
  attribution: string | null,
  extra: Omit<
    Partial<SourceMeta>,
    'id' | 'displayName' | 'providerName' | 'attribution'
  > = {},
): SourceMeta {
  return {
    id,
    displayName,
    providerName,
    attribution,
    coverageNote: null,
    publicVisibility: 'public',
    implementation: 'planned',
    requiresCredential: false,
    activeSet: null,
    staleExpire: null,
    ...extra,
  };
}

/**
 * ------------------
 * 全ソースのカタログ。表示名と出典はここからのみ解決する。
 * ------------------
 */
export const SOURCES: readonly SourceMeta[] = Object.freeze([
  meta('p2p', 'P2P地震情報', '気象庁', '出典：気象庁（再配信：P2P地震情報）', {
    implementation: 'implemented',
  }),
  meta(
    'wolfx-ws',
    '緊急地震速報（Wolfx 経由）',
    '気象庁',
    '出典：気象庁（配信：Wolfx）',
    {implementation: 'implemented'},
  ),
  meta(
    'wolfx-http',
    '緊急地震速報（Wolfx 経由）',
    '気象庁',
    '出典：気象庁（配信：Wolfx）',
    {implementation: 'implemented'},
  ),
  meta('jma', '気象庁 天気予報（東京地方）', '気象庁', '出典：気象庁', {
    implementation: 'implemented',
    coverageNote: '取得範囲は東京地方のみ。全国予報ではない。',
    activeSet: {
      kinds: ['forecast'],
      closure: 'expired',
      scope: '単一取得（東京地方）',
    },
  }),
  // --------------------------------------------------------------
  // Atom 電文ストリーム。ローリングフィードにないことは全て問題なし
  // ではない（集合種別は明示的な解除見出しで解決する）ため、active-set
  // による終了判定はしない。陳腐化期限のネットは、置き換えられた
  // 短命な電文が有効なまま残る期間を制限するだけである。
  // --------------------------------------------------------------
  meta('jma-xml', '気象庁', '気象庁', '出典：気象庁', {
    implementation: 'implemented',
    staleExpire: [
      {
        kinds: ['tornado', 'record-rain', 'linear-rain'],
        staleAfterSec: 6 * 3600,
      },
      {
        kinds: ['warning', 'marine-warning', 'sediment', 'flood'],
        staleAfterSec: 72 * 3600,
      },
    ],
  }),
  // ---------------------------------------------------------------
  // 各ポーリングは水系の1/5を読む（シャードローテーション）ため、
  // 終了判定は実際に読めた水系に限定され、complete には決してならない。
  // ---------------------------------------------------------------
  meta(
    'kawabou',
    '国土交通省 川の防災情報',
    '国土交通省「川の防災情報」',
    '出典：国土交通省 川の防災情報',
    {
      implementation: 'implemented',
      activeSet: {
        kinds: ['river', 'dam'],
        closure: 'resolved',
        scope: '水系（rsys）単位、毎回1/5を巡回',
      },
    },
  ),
  meta(
    'wbgt',
    '環境省 熱中症予防情報',
    '環境省 熱中症予防情報サイト',
    '出典：環境省 熱中症予防情報サイト',
    {
      implementation: 'implemented',
      coverageNote: '季節外は取得件数0件が正常。',
      // -------------------------------------------------------------
      // 検証済みの発行 CSV は現在の警報集合の全体。オフシーズンの
      // 空の結果はデータなしであり、何も閉じない。
      // -------------------------------------------------------------
      activeSet: {
        kinds: ['heat'],
        closure: 'resolved',
        scope: '単一CSV（全国）',
      },
    },
  ),
  meta(
    'evac-portal',
    '都道府県公式ポータル（避難情報）',
    '都道府県公式ポータル',
    '出典：各都道府県公式ポータル',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote:
        '対象は宮城・群馬・埼玉・千葉・神奈川・長野の6県。再配布条件のため既定無効（opt-in）。',
      activeSet: {
        kinds: ['evacuation'],
        closure: 'resolved',
        scope: '都道府県単位（6県）',
      },
    },
  ),
  meta(
    'evac-yahoo',
    'Yahoo!天気・災害',
    'Yahoo!天気・災害',
    '提供：Yahoo!天気・災害',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote:
        '公式ポータル対応6県を除く都道府県が対象。再配布条件のため既定無効（opt-in）。',
      activeSet: {
        kinds: ['evacuation'],
        closure: 'resolved',
        scope: '都道府県単位（41県）',
      },
    },
  ),
  meta(
    'dmdss',
    '気象庁（dmdata.jp 経由）',
    '気象庁',
    '出典：気象庁（配信：dmdata.jp）',
    {
      implementation: 'implemented',
      requiresCredential: true,
      coverageNote: '資格情報必須。ライブ接続は未確認。',
    },
  ),
  meta(
    'usgs',
    '米国地質調査所（USGS）',
    '米国地質調査所（USGS）',
    'Credit: U.S. Geological Survey（USGS）',
    {implementation: 'implemented'},
  ),
  meta(
    'emsc',
    '欧州地中海地震センター（EMSC）',
    '欧州地中海地震センター（EMSC）',
    'Credit: EMSC-CSEM SeismicPortal, https://www.seismicportal.eu（CC BY 4.0）',
    {implementation: 'implemented'},
  ),
  meta(
    'bmkg',
    'インドネシア気象気候地球物理庁（BMKG）',
    'インドネシア気象気候地球物理庁（BMKG）',
    '出典：インドネシア気象気候地球物理庁（BMKG）',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote: '再配布条件のため既定無効（opt-in）。',
    },
  ),
  meta(
    'cwa',
    '台湾 中央気象署（CWA）',
    '台湾 中央気象署',
    '提供機關：交通部中央氣象署（政府資料開放授權條款 OGDL）',
    {
      implementation: 'implemented',
      requiresCredential: true,
    },
  ),
  meta(
    'power-outage',
    '停電情報（一般送配電事業者）',
    '一般送配電事業者10社',
    '提供：一般送配電事業者10社',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote:
        '対応は一般送配電事業者10社全て。中部電力は広域停電のみ対象。再配布条件のため既定無効（opt-in）。',
      activeSet: {
        kinds: ['power-outage'],
        closure: 'resolved',
        scope: '事業者×都道府県単位',
      },
    },
  ),
  meta(
    'telecom-outage',
    '通信障害情報（ドコモ／ソフトバンク／楽天モバイル）',
    'NTTドコモ／ソフトバンク／楽天モバイル',
    '提供：NTTドコモ／ソフトバンク／楽天モバイル',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote:
        'ドコモは地域別状況表、ソフトバンク・楽天モバイルは障害情報一覧の非正常案件のみ。再配布条件のため既定無効（opt-in）。',
      activeSet: {
        kinds: ['telecom-outage'],
        closure: 'resolved',
        scope: '事業者単位（3社。読めた事業者のみ解除対象）',
      },
    },
  ),
  meta('tide', '気象庁', '気象庁', '出典：気象庁', {
    implementation: 'implemented',
  }),
  meta('jma-nowcast', '気象庁 雷ナウキャスト', '気象庁', '出典：気象庁', {
    implementation: 'implemented',
  }),
  meta('jma-risk', '気象庁 キキクル（危険度分布）', '気象庁', '出典：気象庁', {
    implementation: 'implemented',
    // ------------------------------------------------------------
    // 不在で閉じるのは都道府県別 hazard-risk 集約のみ。土砂／洪水
    // タイルのスナップショットは expiresAt で期限切れになる。
    // ------------------------------------------------------------
    activeSet: {
      kinds: ['hazard-risk'],
      closure: 'resolved',
      scope: '単一フレーム（全国タイル）',
    },
  }),
  meta(
    'soramame',
    '環境省 そらまめくん',
    '環境省 大気汚染物質広域監視システム（そらまめくん）',
    '出典：環境省 そらまめくん',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote:
        'PM2.5 1時間値35µg/m³以上の測定局のみ。公式の注意喚起ではない。データ権利のため既定無効（opt-in）。',
      activeSet: {
        kinds: ['air-quality'],
        closure: 'resolved',
        scope: '単一CSV（全国測定局）',
      },
    },
  ),
  meta(
    'ptwc',
    '太平洋津波警報センター（PTWC）',
    '太平洋津波警報センター（PTWC／NOAA）',
    '出典：太平洋津波警報センター（PTWC）',
    {implementation: 'implemented'},
  ),
  meta(
    'xroad',
    '日本道路交通情報センター（JARTIC）',
    'JARTIC（日本道路交通情報センター）xROAD',
    '出典：日本道路交通情報センター（JARTIC）',
    {
      implementation: 'implemented',
      coverageNote: '設計上イベントは生成せず、観測の取得・検証のみ。',
    },
  ),
  meta('fdma', '総務省消防庁', '総務省消防庁', '出典：総務省消防庁', {
    implementation: 'implemented',
    coverageNote:
      '災害情報一覧の件名・日時・PDFリンク。直近報はPDF被害表を検証できた場合のみ数値を構造化。',
  }),
  meta(
    'mlit-road',
    '国土交通省 道路情報／NEXCO東日本',
    '国土交通省 道路情報提供システム／NEXCO東日本',
    '出典：国土交通省 道路情報提供システム／NEXCO東日本',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote: '再配布条件のため既定無効（opt-in）。',
      // ----------------------------------------------------------
      // MLIT の地域リストは現在の通行止め集合。NEXCO の RSS は
      // ローリングウィンドウのため、そのスコープが対象になることはなく、
      // NEXCO 項目は不在では決して閉じない。
      // ----------------------------------------------------------
      activeSet: {
        kinds: ['road-closure'],
        closure: 'resolved',
        scope: '地方単位（国交省10地方。NEXCO RSS分は対象外）',
      },
    },
  ),
  meta(
    'gdacs',
    'GDACS（世界災害警報）',
    'Global Disaster Alert and Coordination System, GDACS',
    '出典：Global Disaster Alert and Coordination System, GDACS',
    {
      implementation: 'implemented',
      coverageNote:
        '自動推定による世界災害警報（地震・熱帯低気圧・洪水・火山・干ばつ・山火事）。公式発表の代替ではない。',
    },
  ),
  meta(
    'nowphas',
    '国土交通省港湾局 ナウファス（NOWPHAS）',
    '全国港湾海洋波浪情報網（ナウファス／NOWPHAS）',
    '出典：全国港湾海洋波浪情報網（ナウファス） https://nowphas.mlit.go.jp/',
    {
      implementation: 'implemented',
      publicVisibility: 'internal_only',
      coverageNote:
        '有義波高・周期・波向の速報値。再配布は出典明示で可能だが、定期的な自動収集を控えるよう案内があるため既定無効（opt-in）。',
    },
  ),
  meta(
    'hko',
    '香港天文台（HKO）',
    '香港天文台（Hong Kong Observatory）',
    'Source: Hong Kong Observatory, Government of the Hong Kong Special Administrative Region (DATA.GOV.HK)',
    {
      implementation: 'implemented',
      coverageNote: '香港有感地震の最新報告のみ。報告がない場合は0件。',
    },
  ),
  meta('dummy', '仮情報源（テスト用）', null, null, {
    publicVisibility: 'internal_only',
    coverageNote: '固定 JSON を返す仮情報源。公開面には出さない。',
  }),
]);

const BY_ID = new Map(SOURCES.map(s => [s.id, s]));

/**
 * ------------------
 * カタログにない id の表示名。内部 id をそのまま出さないための代替。
 * ------------------
 */
export const UNKNOWN_DISPLAY_NAME = '情報源不明';

/**
 * ------------------
 * id からカタログ項目を引く。なければ null を返す。
 * ------------------
 */
export function sourceMeta(id: string): SourceMeta | null {
  return BY_ID.get(id) ?? null;
}

/**
 * ------------------
 * id の表示名を返す。不明な id は中立的なラベルに解決する。
 * ------------------
 */
export function displayNameFor(id: string): string {
  return BY_ID.get(id)?.displayName ?? UNKNOWN_DISPLAY_NAME;
}

/**
 * ------------------
 * メンテナンス tick 用に平坦化した陳腐化期限ルール。
 * ------------------
 */
export function staleExpireRules(): {
  sourceId: string;
  kinds: Kind[];
  staleAfterSec: number;
}[] {
  return SOURCES.flatMap(s =>
    (s.staleExpire ?? []).map(r => ({sourceId: s.id, ...r})),
  );
}
