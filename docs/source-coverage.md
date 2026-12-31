# 出所カバー範囲: ルート、種別、公開可視性

[English](source-coverage.en.md) | [日本語](source-coverage.md)

どのルートが34件の正本イベント種別のうちどれを生成し、公開画面（未認証コンソールビュー、公開API、SSE、速報画像、Botコマンド返信）が各出所をどう扱うか。規約と既定で有効・オプトインの分割は [data-sources.md](data-sources.md) にあります。本ページはカバー範囲と可視性のマトリクスです。

## 公開可視性ポリシー

すべての出所には既定の可視性があります。2つの環境変数リストがそれを上書きします（未知のID、または両リストにあるIDは起動エラーです）。

- `ATLAS_PUBLIC_SOURCES` — 既定が内部であるにもかかわらず、これらの出所を公開画面で公開する。
- `ATLAS_INTERNAL_SOURCES` — 既定が公開であるにもかかわらず、これらの出所を公開画面から隠す。

既定値: オプトイン出所（再配布規約に制限あり）は**内部**です。`ATLAS_SOURCES` で有効化しても、それだけではもう公開されません。公開は別途の明示的な判断です。その他の実装済み出所はすべて**公開**です。`dummy` テスト出所は常に内部であり、公開できません。認証済み呼び出し元（viewerロール以上）は常にすべての出所とイベントを見ます。配信先（webhook / Discord）は運用者が設定し、本ポリシーの影響を受けません。

緊急地震速報（`kind=eew`）は、表示・通知利用が許可される場合でも一部の中継では緊急地震速報データの再配布が制限されるため、`ATLAS_PUBLIC_EEW` によって追加でゲートされます（data-sources.md参照）。

- `summary`（既定）— 表示フィールドのみ: 合成タイトル（緊急地震速報＋地域）、深刻度、状態、時刻、出典表示。本文、マグニチュード、深さ、座標は、DTO、SSE、速報画像のいずれでも差し控えます。
- `off` — 緊急地震速報は公開画面にまったく現れません。
- `full` — 保存されたとおり。有効化されたすべての緊急地震速報中継について再配布許可を持つ運用者のみ。設定されている間、起動とops/statusが警告します。

既定が `full` ではなく `summary` なのは、公開インスタンスが緊急地震速報をデータとして再配信すると中継規約を超える場合があるためであり、`off` ではないのは、表示利用が許可され、緊急地震速報が中核的な災害情報であるためです。公開APIで完全な緊急地震速報を必要とする運用者は、`ATLAS_PUBLIC_EEW=full` を明示的に設定し、許可を確認しなければなりません。

## ルート×種別マトリクス

● = 生成する、— = 生成しない。「既定」は取得既定（有効 / オプトイン / 資格情報）×公開可視性既定です。

| ルート | 既定 | 生成する種別 |
| --- | --- | --- |
| p2p | 有効・公開 | quake, tsunami, eew, userquake |
| wolfx-ws | 有効・公開 | eew |
| wolfx-http | 有効・公開 | eew |
| dmdss | 資格情報・公開 | 既定ではquake, eew, tsunami, quake-advisory（`telegram.earthquake` + `eew.forecast` + `eew.warning`）。火山・気象・定時分類を契約し `ATLAS_DMDSS_CLASSIFICATIONS` に列挙した場合は、volcano, warning, sediment, flood, tornado, record-rain, linear-rain, typhoon, weather-info, forecast, outlook, marine-warning, marine-forecast, heat, tide-infoも。jma-xmlからの同一電文コピーはインシデント重複排除されます（コード＋官署＋地域＋報告時刻） |
| jma | 有効・公開 | forecast（東京地域のみ） |
| jma-xml | 有効・公開 | quake, eew, tsunami, volcano, warning, sediment, flood, tornado, record-rain, linear-rain, typhoon, weather-info, forecast（全国、都道府県ごと）, outlook, marine-warning, marine-forecast, quake-advisory, tide-info |
| kawabou | 有効・公開 | river（観測所ごとのスナップショット）, dam（ダムごとのスナップショット） |
| wbgt | 有効・公開 | heat |
| evac-portal | オプトイン・内部 | evacuation（6都道府県） |
| evac-yahoo | オプトイン・内部 | evacuation（残りの都道府県） |
| usgs | 有効・公開 | quake |
| emsc | 有効・公開 | quake |
| bmkg | オプトイン・内部 | quake |
| cwa | 資格情報・公開 | quake |
| power-outage | オプトイン・内部 | power-outage（10事業者） |
| telecom-outage | オプトイン・内部 | telecom-outage（docomo / softbank / rakuten） |
| tide | 有効・公開 | tide |
| jma-nowcast | 有効・公開 | lightning |
| jma-risk | 有効・公開 | sediment, flood（タイルスナップショット）, hazard-risk（都道府県ごとの有効集合） |
| soramame | オプトイン・内部 | air-quality（PM2.5しきい値観測所） |
| ptwc | 有効・公開 | tsunami |
| xroad | オプトイン・内部 | —（観測のみ、イベントを生成しない） |
| fdma | 有効・公開 | fdma-report（見出し・リンク。検証された場合に被害表を構造化） |
| mlit-road | オプトイン・内部 | road-closure |
| gdacs | 有効・公開 | global-alert |
| nowphas | オプトイン・内部 | wave（有義波高・周期・方向） |
| hko | 有効・公開 | quake（香港の有感地震報告） |
| dummy | —・内部 | —（テストフィクスチャ） |

まだ生成ルートのない種別: `traffic-anomaly` のみです。保存データとクライアントが語彙に依拠できるよう定義されたままです。以下の「カバーされていないもの」を参照してください。

jma-xmlに関する注記: 分類は4つの公開Atomフィード（eqvol / extra / regular / other）をまたぐ電文タイトルによります。重複する電文バリアントは抑制されます（例: VPWW53集約警報だけがイベントになり、同じ警報のR06時系列VPWP50と集約VPWS50による再述も抑制されます）。集合型種別（warning、forecast、outlook、marine-*、weather-info、sediment、flood）は電文コード＋地域ごとに安定した同一性を保つため、再発表は同じイベントを更新し、全解除の見出しがそれを解決します。Atomフィードは有効集合ではなく履歴ウィンドウです。各集合型系列は取り込み前に最新の電文へ潰されるため、再ポーリングで古い電文がリプレイされることは決してなく（解決・有効がポーリングごとに反転します）、内容不変の再発表は遷移を生まず、`updatedAt` も進めません。週間予報（VPFW50）と都道府県概況（VPFG50）は `forecast`（カテゴリーweekly/overview）です。`outlook` は早期警戒・早期天候・季節・2週間のみであり、a2sカテゴリー語彙と一致するため、地域ごとの最新件数はcompat-APIクライアントと一致します。詳細XMLは、本文のない種別（forecast/outlook/marine/weather outlook）と構造化された事実（警報現象、火山レベルと座標）のために礼儀正しく取得します（ポーリングごとの上限、種別ラウンドロビン、不変URLキャッシュ）。保存されるのは構造化された要約だけです。

## 有効集合の解除・失効

一部のルートは、アクティブな項目の**現在の集合**を一覧として公開します。それらについては、正常に読み取られた一覧に存在しない項目は終了しています。`resolved`（現象が終了）または `expired`（スナップショットが置き換えられた）へ移り、遷移は通常の配信判断を通じて `recovered` / `expired` として流れます（ドライランは他のものと同様に記録）。どのルートがこのセマンティクスを持つかは、カタログで出所ごとに宣言されます（`src/sources.ts` の `activeSet`）。決して推論しません。

| ルート | 種別 | 解除 | 部分読み取りのスコープ単位 |
| --- | --- | --- | --- |
| evac-portal | evacuation | resolved | 都道府県（6） |
| evac-yahoo | evacuation | resolved | 都道府県（41） |
| power-outage | power-outage | resolved | 事業者×都道府県 |
| telecom-outage | telecom-outage | resolved | キャリア（3。読み取れたキャリアだけが解除） |
| mlit-road | road-closure | resolved | 国土交通省地域（10）。NEXCO RSS項目は不在では決して解除しない |
| kawabou | river, dam | resolved | 河川システム。各ポーリングは1/5を読み取る（シャードローテーション） |
| jma-risk | hazard-risk | resolved | 全国単一フレーム（タイルsediment/floodはexpiresAt経由で失効） |
| wbgt | heat | resolved | 検証済み単一CSV。オフシーズンの空 = データなし |
| soramame | air-quality | resolved | 全国単一CSV |
| jma | forecast | expired | 単一取得（東京） |

安全ルール（不在を全解除と誤読してはいけません）:

- 取得または解析の失敗は何も解除しません。出所は従来どおり不健康として記録されます。
- 部分読み取りは、実際に読み取られたスコープ内だけで解除します（イベントは `metadata.scopeKey` を運び、アダプターは解析したスコープを報告します）。失敗した都道府県・事業者・地域がその項目を解除することは決してありません。
- 切り詰められた読み取り（アダプターが一覧上限に当たった）は何も解除しません。
- 急激な縮小 — 前回ポーリングの項目数が20以上だった場合にその半分未満 — は、解除を1ポーリング保留します。本物の大量回復は次の一貫したポーリングで解除され、形式変更は回復のためのポーリングを得ます。
- 大量解除（1ポーリングで20件超）は、即時回復通知のバーストではなく、1つのダイジェストとして配信されます。
- `ATLAS_ACTIVE_SET_CLOSURE=off` は解除を完全に無効化します。

これらのルートでは同一性は項目ごとに安定しています（市、自治体、観測所、地域、道路区間）。世帯数、警戒レベル、観測時刻のような変動する値は内容であり同一性ではないため、変更は新規イベント＋取り残された旧イベントではなく、`updated` として届きます。安定した同一性へアップグレードした後の初回ポーリングでは、一覧に存在しないアップグレード前の行が回復・失効として解除されます（大量の場合は集約）。それが意図した滞留分の掃除です。

意図的に有効集合で**ない**ルート: 履歴・上限付き一覧（p2p、usgs、emsc、bmkg、cwa、ptwc、gdacs、fdma — 不在はウィンドウローテーション）、電文ストリーム（jma-xml、dmdss、wolfx — 集合種別は明示的な全解除見出しで解決）、タイルスナップショット（jma-nowcastとjma-riskのsediment/floodタイル — フレームはすでに `expiresAt` 経由で失効）、観測（tide、wave、xroad）。安全網として、jma-xmlの短命な電文種別は、制限された期間再発表されない場合に失効します（tornado/record-rain/linear-rainは6時間、warning/marine-warning/sediment/floodは72時間）。フィードの不在は全解除ではないため、`resolved` ではなく `expired` とラベルされます。

## 経路横断の統合・重複抑制

複数のルートで報告される同じ現象 — p2p、jma-xml、dmdss、usgs、emsc、bmkg、cwa経由の地震、wolfx-ws、wolfx-http、p2p、dmdss経由の緊急地震速報、p2p、jma-xml、ptwc経由の津波 — は1つの**インシデント**です。メンバー報告は自らの行（出所、ルートごとの値、公開可視性ポリシー）を保ちますが、配信と表示はインシデントを、集約された `sources` を持つ1つのイベントとして扱います。

マッチングは設計上保守的です。残された重複は回復可能ですが、別個の地震を統合して消すことは回復不可能です。

- 種別が交わることは決してありません（緊急地震速報と後の地震報告はどちらも配信されます）。ただし、GDACS地震アラート（`global-alert`、eventType EQ）が同じ地震の地震報告と統合する場合を除きます。同じルートの報告が統合されることも決してありません。
- 気象・火山・定時電文種別（warning、volcano、forecast、outlook、marine-*、weather-info、sediment、flood、tornado、record-rain、linear-rain、typhoon、heat、tide-info、quake-advisory）は、代わりに電文の同一性でマッチします。同じ種別、同じ電文コード＋発表官署、矛盾しない地域、15分以内の発表（地域が不明な場合は3分）。これにより、1つの気象庁電文のjma-xmlコピーとdmdssコピーが二重配信されるのを止めます。quake/eew/tsunami電文は、3分ウィンドウで同じ同一性ルールを使います。コード・官署・時刻の欠落はマッチなしを意味します。
- 共有された上流イベントID（wolfx-ws / wolfx-http / dmdataをまたぐ気象庁緊急地震速報EventID）は、時刻の健全性境界とともに即座にマッチします。これは緊急地震速報の高速経路です。最初の中継が直ちに配信し、同じ緊急地震速報の後の中継は抑制されます。
- そうでなければ、発生・発表時刻、震央距離、マグニチュードのすべてが一致しなければなりません。quakeは60秒 / 100km / ΔM0.5、緊急地震速報は30秒 / 100km / ΔM1.0、tsunamiは600秒 / 200km / ΔM0.7（速報の発表時刻はルートごとに異なります）。座標または時刻の欠落は近似マッチなしを意味します。マグニチュードの欠落は時刻・距離の境界を半分にします。

配信: 最初に到着したメンバーがプライマリとなり配信します。他のメンバーの遷移は `duplicate-suppressed` 判断として記録され、何も送信しません。ただし、それらが重要である場合を除きます。プライマリを超える深刻度のエスカレーション、プライマリが速報値である場合の審査済み・最終値、プライマリにない震度点や最大震度、またはプライマリが報告していない緊急地震速報の最終・取消。表示: 公開一覧・アーカイブ・SSEはインシデントごとに1つの代表を示します（ルート優先順位: 国内の公式中継が先。既定で内部のルートは公開ルートより下にランクされ、インシデントが公開画面から消えることはありません）。`sources` は公開メンバールート（表示名＋出典表示。内部メンバーが漏れることは決してありません）を集約します。認証済み運用者は、すべてのメンバーに加えて `incidentId` / `incidentPrimary` / `incidentRepresentative` / `incidentSources` を見ます。`ATLAS_INCIDENT_DEDUP=off` は新規グループ化を止めます（既存グループはグループ化されたままです。運用者は依然としてメンバーを検査できます）。

既知の制限: jma-xmlのquake/tsunami電文はフィードエントリに座標・マグニチュードを欠くことが多いため、電文の同一性、共有ID、またはまったく統合されない形で統合されます（重複が残ります。設計どおりです）。地震でないGDACSアラートが地震報告と統合されることは決してありません。インシデント同士が事後に統合されることは決してありません。プライマリでないメンバーの回復は、その他の遷移と同様に抑制されるため、インシデントは、プライマリルートが回復を報告した場合（または重要な最終報告がいずれかのメンバー経由で到着した場合）に配信上閉じます。

## スナップショットと下流ルート（dam / wave / hazard-risk / telecom / fdma / hko）

記録する価値のある設計判断:

- **river** は、列挙されたすべてのkawabou観測所の観測所ごとのスナップショットです（通常・欠測の観測所は深刻度 `info` で、既定の配信しきい値未満のため、ダイジェストに入ることは決してありません。超過により深刻度が上がります）。通常状態のタイトル・本文・occurredAtはポーリングをまたいで安定しています。値の変更はメタデータにだけ入り、内容不変の再ポーリングは `updatedAt` を進めません。観測所・河川・システム名と、しきい値レベル（standby / flood-caution / evacuation-judgment / flood-danger / flood-occurrence、`*LevelM` キーと互換 `thresholds` オブジェクトとして）は、徐々に取得される（超過河川が先、キャッシュ済み）kawabou観測所マスターから来ます。マスターがまだ取得されていない観測所は、名前・レベルがnullのままです。決して捏造しません。各ポーリングは河川システムの1/5を読み取るため、完全なスナップショットは約50分で組み上がります（damと同じ）。取得されたバンドルは解析が使うフィールドへ投影され、生ペイロードの保存を制限します。
- **dam** は、河川水位のためにすでに取得された同じkawabou河川システムファイル（`tmDam` 行）から来ます。追加の上流リクエストはありません。列挙されたすべてのダムはスナップショットイベントであり（放流中のものだけではありません）、深刻度は `info`、有効集合の解除はriverと同様に河川システムごとです。諸量は品質コードが0の場合にだけ信頼します。欠けた値はnullであり、決してプレースホルダーの0ではありません。ダム・河川・システム名はriverと同じ観測所マスターから来ます（取得されるまでnull）。地域は都道府県です。
- **hazard-risk** は、sediment/floodタイルイベントと共存します。タイルは位置の粒度を保ち、`expiresAt` 経由で失効します。hazard-riskは安定した都道府県ごとの有効集合であり（land/inund/flood_meshをまたぐ最大レベル。簡略化された都道府県境界に対して約1 kmでサンプリングされた色付きピクセル位置から）、10分の `expiresAt` バックストップも運びます。失敗したフレームは何も解除しません。
- **wave**（nowphas）は、tideのようなスナップショット観測です。現在の有義波高を持つ観測所ごとに1イベント、`expiresAt` バックストップ、有効集合の解除なし（欠けた値は欠測であり、全解除ではありません）。出典表示付きの再配布が許可されるにもかかわらず、サイトが定期的な自動収集を控えるよう求めるため、オプトイン・内部です。
- **telecom-outage** は、下流クライアントが検証する3キャリアを対象とします（`carrier` enumはdocomo/softbank/rakuten）。Docomoは状態表です。SoftBank/Rakutenは通知一覧であり、回復によりタイトルが【復旧】を運ぶよう変わり、通知が有効集合から落ちます。キャリアは独立して取得・解析します。読み取れないキャリアは未知として記録され（出所状態・ops状態における部分失敗）、解除スコープから除外されますが、他のキャリアは流れ続けます。ポーリングが失敗するのは、読み取れるキャリアがない場合だけです。SoftBankの一覧ページはJS描画です（静的HTMLには詳細リンクがありません）。そのためアダプターは、ページ自体が呼ぶ公式JSONを読み取ります（`/scsystem/api/CreateJson/?category=mobile&sub_category=important&language=ja-JP`。2026-12-12にライブ検証し、当時すべての通知を回復）。Rakutenは検証済みの詳細リンクの形をキーとし、「リンクなし」を未知として扱います。
- **fdma-report** の被害表は、PDF表の幾何学が曖昧でなく、すべての算術的恒等式（列合計、小計）が成り立つ場合にだけ構造化されます。そうでなければイベントは見出しのみです。空白セルはnullであり、0とは区別されます。災害対策本部（hq）レイアウトは列が交互に入り、再構築されません（`hq: []`）。1件のライブ報告は端から端まで検証され、もう1件の行ラベルは安全に配置できず、設計どおり見出しのみへフォールバックしました。
- **hko** は、オープンデータAPI経由の香港天文台の局地有感報告です（最新報告のみ。`{}` = なし、イベント0件）。地域名はローカライズされ、英語の詳細はメタデータに残ります。

## カバーされていないもの（当面、意図的）

- **traffic-anomaly**（xroad異常検出）— 未実装。異常の検出には、通常交通のベースラインと誤報評価が必要です。それらがなければ、事故、規制、天候、祝日が異常として誤って報告されます。xroadの再配布規約も未確認です（現在は観測のみ）。派生イベントはそのデータを再配布することになります。ベースライン構築、誤報評価、規約の明確化の後にだけ再検討してください。xROADペイロード自体は、品質フラグ付きの方向・車種別交通量（5分あたりの車両数）だけを運びます。速度、渋滞長、道路名、区間、原因はありません。したがって、出力すべき `congestionLengthKm` / `averageSpeedKmh` のようなキーは存在しません。存在する交通イベントである `road-closure`（mlit-road）は、構造化された `roadName` / `roadSection` / `roadSectionStart` / `roadSectionEnd` / `roadCause` / `roadDirection` / `roadRestrictionType` / `roadCategory` / `roadSectionLengthKm`（渋滞長ではなく、規制の長さkm）/ `restrictionStartedAt` / `restrictionScheduledEndAt` メタデータを運び、出所がフィールドを述べていない場合は明示的なnullを伴います（国土交通省一覧: 方向なし。NEXCO RSS: タイトルのみのため、カテゴリー、長さ、予定なし）。
- **複数モデル予報比較**（例: 気象庁と海外モデル）— イベント種別ではありません。アダプターではなくスナップショットAPIになります。上記の全国・都道府県ごとの `forecast`/`outlook` イベントが、イベントモデルでのカバー範囲です。
- **強震モニタ・SeedLink式ストリーム** — 他所での評価のみ。統合していません。

## 公開API画面

- `GET /api/v1/events`、`GET /api/v1/archive` — フィルタ: `kind` / `kinds`（カンマ一覧）、`severity` / `minSeverity`、`status`、`source`、`from`/`to`（発生期間）、`since`（最終確認差分取得）、`q`（アーカイブキーワード）、`limit`/`offset` と `cursor` ページング（応答内の `nextCursor`。カーソルページは先頭挿入の下で安定し、offsetは互換性のために保持）。
- `GET /api/v1/sources` — 匿名呼び出し元には公開出所のみ、出所ごとに `visibility` 付き。
- `GET /api/v1/stream` — メッセージごとの `id:` を伴うSSE。`Last-Event-ID`（ヘッダーまたは `?lastEventId=`）で再接続し、リングバッファ（`ATLAS_SSE_REPLAY_BUFFER`、既定500）から見逃したメッセージをリプレイします。バッファより古いギャップは `event: resync` メッセージを生みます。一覧APIを再取得してください。
- 公開GETは `ETag`＋`Cache-Control: public, max-age=…`（`ATLAS_PUBLIC_CACHE_MAX_AGE_SEC`、既定15）を運び、`If-None-Match` を304で尊重します。認証済み応答は `no-store` です。
- CORSは、`ATLAS_CORS_ORIGINS` が明示的なオリジン（カンマ区切り、`*` なし）を列挙しない限り無効です。それらのオリジンだけが、プリフライトを含め反映されます。
- 公開画面はクライアントIPごとにレート制限されます（`ATLAS_PUBLIC_RATE_LIMIT_WINDOW_SEC` あたり `ATLAS_PUBLIC_RATE_LIMIT_COUNT`、既定600/60秒。0 = 無制限）。超過は `Retry-After` 付きの429を返します。認証済み呼び出し元と `/healthz` は免除されます。リバースプロキシの背後では、プロキシが `X-Forwarded-For` を上書きする場合にだけ `ATLAS_TRUST_PROXY=on` を設定してください。そうでなければ、すべてのクライアントが1つのバケットを共有します。
