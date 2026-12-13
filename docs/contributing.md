# docloop を直す

docloop 自体を直す人向け。使い方は [README](../README.md)、仕組みは [architecture.md](architecture.md) にある。

## 開発環境

要るものは、Node.js と、Microsoft Edge か Google Chrome。

```
git clone <このリポジトリ>
cd docloop
npm install
```

このリポジトリの直下で、置き場所を指定して Claude Code を起動する。指定したセッションにだけ読み込まれる。

```
claude --plugin-dir .
```

## テスト

```
npm test
```

- ハーネス、テーマ、査読エージェントの指示、Skill のどれを変えたときも通す。
- 表示とテーマの機械検査は、テストの中でも実際にブラウザを起動する。
- 実機での確認は、適当なプロジェクトで `/docloop:html-report` を1回流す。見るのは、機械検査の結果が返ること、引き渡しで作成記録が開くこと、判定が選択肢から記録されること。

## 構成

リポジトリの直下が、そのままプラグインになっている。

| フォルダ | 中身 |
|---|---|
| `.claude-plugin/plugin.json` | プラグインの名前と版 |
| `skills/html-report/` | Skill |
| `agents/doc-reviewer.md` | 査読エージェント |
| `hooks/hooks.json` | hook の登録 |
| `harness/`、`theme/`、`docloop.config.json`、`.textlintrc.json` | ハーネス、テーマ、設定 |
| `test/` | テスト |
| `docs/` | 文書 |

- 道具の場所(このリポジトリ)と作業の場所(使っているプロジェクトの `docloop-runs/`)は別。ハーネスは、道具の場所には書かない。
- このリポジトリの `.claude/` には何も置かない。
- `/plugin install` でのユーザー全体への導入には対応しない。

## 決まりごと

- 用語は [glossary.md](glossary.md) に従う。コード、画面の文言、文書で、同じものを別の言葉で呼ばない。
- 決定論的な機械検査と、AI の判断である査読を、同じ言葉で呼ばない。
- 合否と番号を決めるのは `harness/gate.mjs` だけにする。
- 実行の状態(`state.json`)に置くのは、文書の位置だけ。作成エージェントの振る舞いを追う旗は、実機で問題が出てから足す。
- 報告書の見た目は、テーマ(`theme/theme.css`)で決める。Skill に見た目の指示を文章で足さない。
- 作成記録に置くのは、見出し、項目名、記録の値だけ。説明文や注記は置かない。
- スクリプトは Node で書く。
- ハーネス自体を直すときは、先に `node harness/cli.mjs pause` でゲートを外すか、進行中の実行のない状態で作業する。
