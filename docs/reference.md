# コマンド、設定、記録

## コマンド

作成エージェントには、ハーネスがプラグインの置き場所を含めた書き方(`node "置き場所/harness/cli.mjs" verify`)で伝える。このリポジトリの直下では、次の形で打てる。`start`、`verify`、`status`、`open`、`record`、`theme`、`resume` は、hook が許可の確認を省く。

```
node harness/cli.mjs start [--slug 名前] [--review gate|advisory|off] [--max-review-fix N]
node harness/cli.mjs configure [--review …] [--max-review-fix N]   最初に検証にかける前だけ
node harness/cli.mjs confirm-premise   依頼者が前提を確認したことを記録する
node harness/cli.mjs verify      ドラフトを検証にかけ、次にすることを表示する
node harness/cli.mjs status      いまの状態
node harness/cli.mjs open        作成記録を作り直して開く
node harness/cli.mjs theme       ドラフトのテーマ(style 要素)を theme/theme.css の内容に戻す
node harness/cli.mjs verdict approve|reject|abandon "コメント"   依頼者の判定を記録する(選択肢への回答が記録されなかったときの予備)
node harness/cli.mjs pause       ゲートを外す(ハーネス自体を直すとき)
node harness/cli.mjs resume [実行ID]
npm test
```

## 設定

合格条件と上限は `docloop.config.json` で変える。

| 設定 | 意味 | 既定 |
|---|---|---|
| `maxReviewFix` | 査読の不合格による自動修正の上限。依頼者が選ぶ値の既定(引き渡しごとに数え直す) | 2 |
| `maxMechanicalFix` | 機械検査の違反による自動修正の安全弁。依頼者には尋ねない(引き渡しごとに数え直す) | 5 |
| `review` | 査読の使い方(`gate`、`advisory`、`off`) | `gate` |
| `reviewMinEach`、`reviewMinAverage` | 査読の合格条件。6観点それぞれの下限と、平均の下限。修正必須の指摘が1件でもあれば不合格 | 3、4.0 |
| `textlintMaxErrors` | 文章の違反を何件まで許すか | 0 |
| `confirmPremise` | 前提を依頼者に確認するか。無人で回すときは false | true |

## 記録

実行ごとに、使っているプロジェクトの下に `docloop-runs/実行ID/` ができる。

| ファイル | 内容 |
|---|---|
| `request.md` | 依頼の原文。開始の直前の依頼者の発言を、ハーネスが記録する。`start` は依頼文を引数に取らない |
| `premise.md`、`report.html`、`changelog.md` | 前提、文書、修正の記録。作成エージェントが書く |
| `versions/0.1/` | そのバージョンの文書の控え、機械検査の結果(`checks.json`)、画面の画像、査読の結果(`review.json`) |
| `log.jsonl` | 機械検査のたびの違反件数、バージョンごとの機械検査と査読の結果、バージョンの番号、依頼者の判定の履歴。ハーネスだけが書く |
| `record.html` | 作成記録 |
| `rejections.md` | 依頼者の却下のコメント(原文のまま)。却下があったときだけ、ハーネスが書く。査読エージェントに渡す |

作成記録に出るもの:

- **バージョンの履歴**: 1行が1つのバージョン。機械検査、査読、依頼者の順に、結果を並べる。機械検査の欄には、そのバージョンに至るまでの検査の回数と、違反件数の最初と最後を添える。
- **機械検査の違反件数**: ドラフトの検査と検証時の検査の件数を、起きた順に並べる。段は機械検査の種類(文章、表示、テーマ、整合)ごと。
- **査読の採点**: 観点ごとの点数、指摘の件数、合否と、合格の条件。
- **機械検査の規則と結果**: 最後のバージョンについて、規則ごとの対象と結果。
- **バージョンごとの詳細**: 機械検査の違反、査読エージェントの講評と指摘、依頼者の判定、画面の画像。

レポートに置くのは、見出し、項目名、記録の値だけ。説明文や注記は置かない。
