# earth-signal-ingest

[English](README.md) | [日本語](README.ja.md)

災害・インフラ情報の取得アダプタ集です。気象庁XML、dmdata.jp、
P2P地震情報、USGS、EMSC、PTWC、GDACSなど、公式・公開情報源から
イベントを取得し、共通のイベント型へ正規化します。

## 使い方

```sh
npm install @atlas-earth-signal/earth-signal-ingest
```

実装済みは27経路です。再配布条件が制限される8経路
（evac-portal、evac-yahoo、bmkg、power-outage、telecom-outage、
soramame、mlit-road、nowphas）と、イベントを生成しない観測専用の
xroad は既定で無効（opt-in）で、有効化しても既定では公開面に
出ません。資格情報必須の cwa / dmdss は、APIキーが無い間は
取得せず待機します。したがって既定で有効なのは18経路
（キー必須2経路を含む）です。

情報源ごとの有効化・認証情報は環境変数で指定します
（`ATLAS_SOURCES`、`ATLAS_PUBLIC_SOURCES`、
`ATLAS_INTERNAL_SOURCES`、`ATLAS_CWA_API_KEY`、
`ATLAS_DMDSS_API_KEY`、`ATLAS_DMDSS_CLASSIFICATIONS`）。
詳細は `docs/data-sources.md` と `docs/source-coverage.md` を
参照してください。

## 開発

```sh
npm ci
npm run verify
```

Node.js 22 以上が必要です。ライセンスは MIT です。

依存関係の更新・戻し手順は [docs/dependencies.ja.md](docs/dependencies.ja.md) を参照してください。

