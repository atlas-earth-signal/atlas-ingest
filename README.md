# earth-signal-ingest

災害・インフラ情報の取得アダプタ集です。気象庁XML、dmdata.jp、
P2P地震情報、USGS、EMSC、PTWC、GDACSなど、公式・公開情報源から
イベントを取得し、共通のイベント型へ正規化します。

## 使い方

```sh
npm install @atlas-earth-signal/earth-signal-ingest
```

情報源ごとの有効化・認証情報は環境変数で指定します。
詳細は `docs/data-sources.md` と `docs/source-coverage.md` を参照してください。

## 開発

```sh
npm ci
npm run verify
```

Node.js 22 以上が必要です。ライセンスは MIT です。
