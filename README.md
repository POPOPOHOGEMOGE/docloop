# docloop

docloop は、Claude Code に HTML の報告書を書かせるためのプラグインです。AI が書いた報告書に対し、プログラムによる検査、別の AI による査読、人による承認を行い、問題が見つかれば修正させます。

報告書と検証の経過例は以下で確認可能です。(PDF は出力された HTML を変換したもの)

- 報告書の例: [PDF](examples/pdf/harness-constraint-report.pdf)、[HTML](examples/20261213-213217-harness-constraint/report.html)
- 作成記録の例: [PDF](examples/pdf/harness-constraint-record.pdf)、[HTML](examples/20261213-213217-harness-constraint/record.html)

docloop は次のような分担で文書の品質向上を図ります。

| 段階 | 確認主体 | 確認内容 |
|---|---|---|
| 機械検査 | プログラム | 文章の規則に違反していないか。色、書体、文字サイズなどのデザインが、定められたテーマ通りか |
| 査読(省略可) | 査読エージェント | 内容が依頼の目的と読者に合っているか。根拠と論理に無理がないか |
| 承認 | 依頼者(人間) | 完成としてよいか |

```mermaid
%%{init: {"flowchart": {"rankSpacing": 28, "nodeSpacing": 30, "padding": 10}}}%%
flowchart LR
    premise["前提の確認<br>依頼者"] --> write["作成と修正<br>作成エージェント"]
    write --> mech{{"機械検査<br>プログラム"}}
    mech --> review{{"査読(省略可)<br>査読エージェント"}}
    review --> approve{{"承認<br>依頼者"}}
    mech -. 違反あり .-> write
    review -. 不合格 .-> write
    approve -. 却下 .-> write
```

なお、機械検査では、次のような規則をプログラムでチェックします。

| 種類 | 利用ツール | 確かめる内容の例 |
|---|---|---|
| 文章 | textlint | 読点は1文に3つまで。同じ助詞を1文で繰り返さない。二重否定、ら抜き言葉、冗長な表現を使わない |
| 表示 | ブラウザ | 幅 1280px と 390px で横スクロールが出ない。外部のファイルを読み込まない |
| テーマ | ブラウザ | 表示された色、書体、文字サイズが、テーマの値だけである |
| 整合 | ブラウザ | ページ内リンクの行き先がある |

文章に係るものは、textlint の技術文書向けの規則集 [preset-ja-technical-writing](https://github.com/textlint-ja/textlint-rule-preset-ja-technical-writing) です。他一覧は [docs/checks.md](docs/checks.md) にあります。

以降、報告書を書く AI を「作成エージェント」、機械検査と査読を合わせて「検証」と呼びます。

- 機械検査は必須、査読を行うかどうかは選択式です。
- 検証で問題が見つかっている間、hook が作業の終了を止めるため、作成エージェントは修正を続けます。
- 修正回数には上限があり、上限に達しても問題が残る場合はそれを示したうえで依頼者に報告書を渡します。
  - 機械検査は無限ループ抑止のため、検査終了までに行う修正は5回まで
  - 査読の不合格による修正は既定で2回まで
- 検証と承認の経過は「作成記録」という HTML のページにまとめられます(作成後自動で開きます)。

[![作成記録の画面](docs/images/record.png)](examples/pdf/harness-constraint-record.pdf)

## 必要なもの

- Claude Code
- Node.js
- Microsoft Edge または Google Chrome(機械検査においてCSSの表示等をチェックするため使用)

## インストール

プロジェクトのフォルダの中の `.claude/skills/docloop/` に、このリポジトリをクローン、またはzipでダウンロード後、解凍したものを配置してください(docloopフォルダ直下に.claude-pluginフォルダが配置されるように)。

```
cd 自分のプロジェクト
git clone https://github.com/POPOPOHOGEMOGE/docloop.git .claude/skills/docloop
cd .claude/skills/docloop
npm ci
```

`npm ci` は、リポジトリに含まれるロックファイル(`package-lock.json`)に記録されたバージョンを、そのままインストールします。

次に、プロジェクトのフォルダで `claude` を起動します。このフォルダを信頼するかどうかの確認が表示されるので、同意してください。`/docloop:html-report` というコマンドが使えるようになります。

- docloop は、作成した報告書と記録を、プロジェクトのフォルダの `docloop-runs/` に保存します。
- プロジェクトを git で管理している場合、`.claude/skills/docloop/` と `docloop-runs/` は、未追跡のファイルとして表示されます。管理に含めない場合は、`.gitignore` に追加してください。

## 使い方

Claude Code で、`/docloop:html-report`と入力しEnterした後、エージェントからの指示に従ってください。
```
/docloop:html-report
```

次のように依頼まで続けて記載することも可能です。
```
/docloop:html-report 中堅製造業の経営層向けに、ハーネスエンジニアリングの発展の歴史に関する報告書を作ってください
```

実行すると、次の順に進みます。

1. **前提の確認**: 作成エージェントが、依頼の内容を整理して示します。よければ承認し、違っていれば直したい点を伝えます。査読を行うかどうかもこの際選びます。
2. **作成と検証**: 作成エージェントが報告書を書きます。報告書のファイルが書き換えられるたびに機械検査が実行され、違反があれば作成エージェントに返されます。査読は機械検査の違反がなくなった後行われます。
3. **引き渡し**: 検証を通った報告書が依頼者に示され、作成記録がブラウザで開きます。報告書を承認するか却下するかを質問されます。
4. **却下した場合**: 直したい点をコメントとして入力します。作成エージェントはコメントに従って報告書を修正し、もう一度検証を受けてから、あらためて引き渡します。依頼者が承認するまで、これを繰り返します。

査読の扱いは、依頼文と一緒にオプションで指定することもできます([docs/reference.md](docs/reference.md))。

### 出力されるファイル

依頼1件ごとに、`docloop-runs/` の下にフォルダが1つ作られます。フォルダ名は、開始した日時と短い名前の組み合わせです(例: `20261213-181632-harness-constraint`)。

| ファイル | 内容 |
|---|---|
| `report.html` | 報告書。画像やスタイルシートなどの外部のファイルを参照しない、単一の HTML ファイル。このファイルだけを渡せば表示できる |
| `record.html` | 作成記録 |
| `versions/` | 査読を受けた時点と、依頼者に引き渡した時点の報告書のコピー。引き渡すたびに 1.0、2.0 と番号が進む |

フォルダには、このほかに検証の結果や依頼者の判定の記録が保存されます。一覧は [docs/reference.md](docs/reference.md) にあります。

## 実行例

`examples/20261213-213217-harness-constraint/` に、実際の依頼1件で出力されたファイルを置いています。依頼は、「巨大なハーネスは将来 LLM の性能を拘束する」という言説の趣旨と評価を、報告書にまとめるというものです。

| ファイル | 内容 |
|---|---|
| [request.md](examples/20261213-213217-harness-constraint/request.md) | 依頼の原文 |
| [premise.md](examples/20261213-213217-harness-constraint/premise.md) | 依頼者が確認した前提 |
| `report.html` | 依頼者が承認した報告書(バージョン 3.0) |
| `record.html` | 作成記録 |
| `versions/` | バージョン 1.0、1.1、2.0、3.0 の報告書のコピーと、それぞれの機械検査と査読の結果 |

HTML のファイルは、リポジトリを取得したうえで、ブラウザで開いて確認します。冒頭の2つの PDF は、このフォルダの `report.html` と `record.html` を変換したものです。

この例では、次のような経過をたどりました。

- 最初のドラフトで機械検査により違反を13件検知。3回目の機械検査で0件に。
- 依頼者は、バージョン 1.0 を却下。
- バージョン 1.1 は、査読で不合格。作成エージェントが自動修正も、査読の結果は不合格のまま。自動修正の上限(この例では1回)に達したため、不合格であることを示したうえで、バージョン 2.0 として依頼者に引き渡し。
- 依頼者は、バージョン 2.0 を却下し、3.0 を承認。
 
## カスタマイズ

報告書の書き方や検査の内容を変えるには、次のファイルを変更します。

| 変えたいもの | 変更するファイル |
|---|---|
| 文章の書き方、表現方法の方針 | `skills/html-report/principles.md` |
| 作業の手順、前提の書き方、依頼者に確認する内容 | `skills/html-report/SKILL.md` |
| 日本語の文章の規則追加 | `.textlintrc.json` |
| 表示、テーマ、整合の規則 | `harness/checks.mjs` |
| 色、書体、文字サイズ | `theme/theme.css` |
| 本文の文字数の下限や、自動修正の上限などの数値 | `docloop.config.json` |
| 査読の観点 | `agents/doc-reviewer.md` |

### 方針と規則の使い分け

- プログラムで判定できる内容は、機械検査の規則にすべきです。たとえば、1文の長さ、使ってよい色、ブラウザ上での横スクロールの有無などです。
- 機械的に判断困難な内容は、`principles.md` に書きます。

## トラブルシューティング

`/docloop:html-report` が入力の候補に表示されない場合は、次の3つの原因を確認してください。

| 原因 | 対処 |
|---|---|
| Claude Code を、プロジェクトのフォルダの直下以外(親のフォルダやサブフォルダ)で起動している。Claude Code が調べるのは、起動したフォルダの `.claude/skills/` だけである | プロジェクトのフォルダの直下で起動する |
| フォルダを信頼するかどうかの確認が表示されなかった。親のフォルダが信頼済みで、プロジェクトのフォルダが git リポジトリでない場合、Claude Code は確認を表示せず、docloop も読み込まない | プロジェクトのフォルダで `git init` を実行してから、Claude Code を起動し直す |
| 確認に同意した直後である。docloop の読み込みは、同意より前に済んでいる | `/reload-plugins` を実行するか、Claude Code を起動し直す |

## ドキュメント

| 知りたいこと | 文書 |
|---|---|
| 用語の定義等 | [docs/glossary.md](docs/glossary.md) |
| 処理の流れ | [docs/architecture.md](docs/architecture.md) |
| 機械検査の規則の一覧と、報告書のテーマ | [docs/checks.md](docs/checks.md) |
| オプション、コマンド、設定、保存されるファイルの一覧 | [docs/reference.md](docs/reference.md) |
| docloop 自体を変更する場合の手順 | [docs/contributing.md](docs/contributing.md) |

## ライセンスと免責

docloop は MIT ライセンスで提供します。全文は [LICENSE](LICENSE) にあります。

- docloop は、現状のまま、無保証で提供されます。利用によって生じた損害について、作者は責任を負いません。
