// テーマ。報告書の見た目を決める CSS(theme/theme.css)を、ハーネスが持つ。
// 実行を開始すると、テーマを入れた雛形を report.html として置く。作成エージェントは、その中に本文を書く。
// テーマの style 要素は data-docloop-theme の印で見分け、内容が theme/theme.css と同じかを機械検査で確かめる。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const OPEN = "<style data-docloop-theme>";
const BLOCK = /<style data-docloop-theme>([\s\S]*?)<\/style>/g;

// 改行コードと行末の空白の違いは、同じ内容として扱う。
const normalize = (css) => css.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();

export function themeCss() {
  return fs.readFileSync(path.join(ROOT, "theme", "theme.css"), "utf8");
}

// テーマが決めている値の名前(CSS 変数)。値そのものは、ブラウザでテーマだけを開いて求める(checks.mjs)。
export function themeTokens() {
  return [...new Set([...themeCss().matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]))];
}

const block = () => `${OPEN}\n${normalize(themeCss())}\n</style>`;

// テーマの style 要素が1つだけあり、内容が theme/theme.css と同じか。
export function themeIntact(html) {
  const found = [...html.matchAll(BLOCK)];
  return found.length === 1 && normalize(found[0][1]) === normalize(themeCss());
}

// 文書のテーマを theme/theme.css の内容に戻す。なければ、ほかの style 要素の前(それもなければ head の末尾)に入れる。
export function restoreTheme(html) {
  let first = true;
  const out = html.replace(BLOCK, () => (first ? ((first = false), block()) : ""));
  if (!first) return out;
  const at = out.search(/<style\b|<\/head>/i);
  return at < 0 ? `${block()}\n${out}` : `${out.slice(0, at)}${block()}\n${out.slice(at)}`;
}

// 雛形。作成エージェントは title を埋め、main の中に本文を書く。
export function scaffold() {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title></title>
${block()}
</head>
<body>
<main>
</main>
</body>
</html>
`;
}
