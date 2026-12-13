// 機械検査そのものを、わざと崩したサンプルで確かめる。Edge か Chrome が要る。
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMechanical } from "../harness/checks.mjs";

const bad = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "bad.html");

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
  for (const kind of ["textlint", "render", "consistency"]) assert.equal(byKind(kind), r.counts[kind], kind);
  assert.equal(r.rules.length, 10);
  assert.ok(r.rules.every((x) => x.name && x.target && !x.empty));
  assert.ok(r.examined.figureKeysRepeated >= 1 && r.examined.totalTables >= 1 && r.examined.anchors >= 1, "確かめた対象の数");
});
