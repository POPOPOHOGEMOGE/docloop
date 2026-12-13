// 機械検査そのものを、わざと崩したサンプルで確かめる。Edge か Chrome が要る。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMechanical } from "../harness/checks.mjs";
import { restoreTheme, scaffold, themeIntact } from "../harness/theme.mjs";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const bad = path.join(fixtures, "bad.html");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docloop-theme-"));
// テーマ入りの雛形に、見本の本文を入れた文書。extra は main の末尾に足す。
const themed = (extra = "") => scaffold().replace("<title></title>", "<title>テーマの見本</title>").replace("<main>\n</main>", () => `<main>\n${fs.readFileSync(path.join(fixtures, "themed-body.html"), "utf8")}${extra}</main>`);
const check = async (name, html) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, html);
  return runMechanical(file);
};
const violations = (r, rule) => r.rules.find((x) => x.kind === "theme" && x.check === rule).violations;

test("崩したサンプルから、文章・表示・整合の違反を検出し、何か所確かめたかも返す", async () => {
  const r = await runMechanical(bad);
  const has = (category, pattern) => r.findings.some((f) => f.category === category && pattern.test(`${f.where} ${f.message}`));
  assert.equal(r.pass, false);
  assert.ok(has("textlint", /冗長/), "冗長表現");
  assert.ok(has("textlint", /sentence length/), "文の長さ");
  assert.ok(has("render", /横スクロール/), "横スクロール");
  assert.ok(has("consistency", /hours-cut.*30% と 25%/), "数値の食い違い");
  assert.ok(has("consistency", /合計行は 1200.*1300/), "表の合計");
  assert.ok(has("consistency", /#appendix/), "リンク切れ");
  // 規則ごとの結果。違反の件数は、種類ごとの件数と合う。対象がない規則は empty になる。
  const byKind = (kind) => r.rules.filter((x) => x.kind === kind).reduce((n, x) => n + x.violations, 0);
  for (const kind of ["textlint", "render", "theme", "consistency"]) assert.equal(byKind(kind), r.counts[kind], kind);
  assert.equal(r.rules.length, 15);
  assert.equal(violations(r, "block"), 1, "テーマのない文書");
  assert.ok(r.rules.every((x) => x.name && x.target && !x.empty));
  assert.ok(r.examined.figureKeysRepeated >= 1 && r.examined.totalTables >= 1 && r.examined.anchors >= 1, "確かめた対象の数");
});

test("テーマ: 雛形にテーマの部品だけで書いた文書は、ライトでもダークでも違反なし", async () => {
  const r = await check("themed.html", themed());
  assert.equal(r.counts.theme, 0, JSON.stringify(r.findings.filter((f) => f.category === "theme")));
  const colors = r.rules.find((x) => x.check === "colors");
  assert.match(colors.target, /色 \d+ 箇所\(ライト、ダーク\)/);
  assert.ok(r.examined.theme.colors > 50 && r.examined.theme.sizes > 20, "確かめた対象の数");
});

test("テーマ: テーマにない色・書体・文字サイズと、足りないコントラストを、表示結果から検出する", async () => {
  const extra = [
    '<p style="color:#123456">テーマにない色の文字です。</p>',
    '<p style="font-family:serif;font-size:15px">テーマにない書体と大きさの文字です。</p>',
    '<p style="color:var(--border)">背景との差が小さい文字です。</p>',
    '<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/><text x="1" y="8" font-family="Arial">a</text></svg>',
    // 文書の側でテーマの変数を上書きしても、テーマの色にはならない。
    '<style>.x { --muted: #ffeeee; background: var(--muted); }</style><div class="x">上書きした変数の背景</div>',
  ].join("\n");
  const r = await check("off-theme.html", themed(extra));
  const messages = (rule) => r.findings.filter((f) => f.check === rule).map((f) => `${f.where} ${f.message}`).join("\n");
  assert.match(messages("colors"), /ライト、ダーク テーマにない色 rgb\(18, 52, 86\) が 1 箇所/);
  assert.match(messages("colors"), /rgb\(255, 0, 0\).*図形の塗り/);
  assert.match(messages("colors"), /rgb\(255, 238, 238\).*背景/);
  assert.equal(violations(r, "colors"), 3);
  assert.match(messages("fonts"), /serif/);
  assert.match(messages("fonts"), /Arial.*<text>/);
  assert.equal(violations(r, "fonts"), 2);
  assert.match(messages("sizes"), /15px/);
  assert.equal(violations(r, "sizes"), 1);
  assert.match(messages("contrast"), /コントラスト比が 1\.\d\d です/);
  assert.equal(violations(r, "block"), 0);
  assert.equal(r.pass, false);
});

test("テーマ: style 要素を書き換えた文書は違反になり、restoreTheme で戻せる", async () => {
  const broken = themed().replace("--radius: 0.625rem;", "--radius: 0;");
  assert.equal(themeIntact(themed()), true);
  assert.equal(themeIntact(broken), false);
  assert.equal(themeIntact(themed().replace(/\n/g, "\r\n")), true, "改行コードの違いは同じ内容として扱う");
  const r = await check("broken.html", broken);
  assert.equal(violations(r, "block"), 1);
  assert.equal(themeIntact(restoreTheme(broken)), true);
  // テーマのない文書には、ほかの style 要素の前に入れる(後に書いた CSS が、テーマより優先されるように)。
  const added = restoreTheme("<html><head><title>t</title><style>.a{}</style></head><body></body></html>");
  assert.equal(themeIntact(added), true);
  assert.ok(added.indexOf("data-docloop-theme") < added.indexOf(".a{}"));
});
