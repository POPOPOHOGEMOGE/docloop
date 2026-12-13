# docloop を変更する

この文書は、docloop 自体を変更する人に向けたものです。使い方は [README](../README.md)、仕組みは [architecture.md](architecture.md) にあります。

## 開発環境の準備

必要なものは、Node.js と、Microsoft Edge または Google Chrome です。

```
git clone https://github.com/POPOPOHOGEMOGE/docloop.git
cd docloop
npm ci
```

変更を試すときは、リポジトリの直下で、docloop の置き場所を指定して Claude Code を起動します。

```
claude --plugin-dir .
```

この指定を付けて起動したセッションにだけ、docloop が読み込まれます。README の手順でプロジェクトにインストールする必要はありません。

## 依存ライブラリの更新

依存ライブラリのコードは、報告書を書き換えるたびに、利用者の権限で実行されます。このため、公開されて間もないバージョンは使いません。

- `.npmrc` に `min-release-age=7` を設定しています。`npm install` や `npm update` で依存を解決するとき、公開から7日たっていないバージョンは選ばれません。
- 更新した後は、`npm audit` と `npm test` を実行し、`package-lock.json` をコミットします。
- 利用者は `npm ci` でインストールするので、ロックファイルに記録されたバージョンがそのまま入ります。

## テスト

```
npm test
```

- ハーネス、テーマ、Skill、査読エージェントの定義のどれを変更した場合も、テストを実行して、すべて通ることを確かめます。
- テストは、表示とテーマの機械検査のために、実際にブラウザを起動します。
- テストは、Claude Code を起動しません。hook が Claude Code から実際に呼ばれるかどうかは、テストでは確かめられません。変更後に、`/docloop:html-report` を1回実行して確かめます。確かめる点は、ドラフトを書き換えたときに機械検査の結果が返ること、引き渡しのときに作成記録が開くこと、依頼者の判定が選択肢から記録されることの3つです。

## リポジトリの構成

リポジトリの直下が、そのまま Claude Code のプラグインになっています。

| パス | 内容 |
|---|---|
| `.claude-plugin/plugin.json` | プラグインの名前とバージョン |
| `skills/html-report/` | Skill |
| `agents/doc-reviewer.md` | 査読エージェントの定義 |
| `hooks/hooks.json` | hook の登録 |
| `harness/` | ハーネスのスクリプト |
| `theme/theme.css` | 報告書のテーマ |
| `docloop.config.json`、`.textlintrc.json` | 設定 |
| `test/` | テスト |
| `docs/` | 文書 |
| `examples/` | 実行例。実際の依頼1件で出力されたフォルダから、作業用の `.drafts/` を除いたもの。`examples/pdf/` は、その `report.html` と `record.html` を `node examples/to-pdf.mjs 実行ID 短い名前` で PDF に変換したもの |

- ハーネスは、docloop を置いたフォルダには何も書き込みません。報告書と記録は、利用しているプロジェクトのフォルダの `docloop-runs/` に保存します。
- このリポジトリの `.claude/` には、何も置きません。
- `/plugin install` によるインストールには対応していません。`/plugin install` は、プラグインをホームフォルダの `~/.claude/` にコピーするためです。

## 変更するときの規則

- 用語は [glossary.md](glossary.md) に従います。コード、画面の文言、文書で、同じものを別の言葉で呼びません。
- 機械検査の結果と査読の結果を、同じ言葉で表しません。機械検査は決定論的なプログラムの結果であり、査読は AI の判断であるためです。
- 査読の合否と、バージョンの番号を決める処理は、`harness/gate.mjs` だけに置きます。
- 実行の状態(`state.json`)に保存するのは、報告書がどの段階にあるかを表す値だけにします。作成エージェントが手順を守ったかどうかを追跡する値は、実際の実行で問題が起きてから追加します。
- 報告書の見た目は、テーマ(`theme/theme.css`)で定めます。見た目についての指示を、Skill に文章で追加しません。
- 作成記録に表示するのは、見出し、項目名、記録された値だけにします。説明の文章や注記は追加しません。
- スクリプトは、Node.js で書きます。
- 実行が進行中のセッションでハーネスを変更する場合は、先に `node harness/cli.mjs pause` でゲートを解除します。解除しないと、hook がハーネスのファイルへの書き込みを拒否します。
