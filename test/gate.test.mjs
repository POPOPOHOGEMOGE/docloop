// ゲートの状態遷移と hook の入出力を確かめる。機械検査は差し替え、ブラウザは使わない。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.DOCLOOP_RUNS = fs.mkdtempSync(path.join(os.tmpdir(), "docloop-test-"));

let lib, gateMod, themeMod, recordMod;
before(async () => {
  lib = await import("../harness/lib.mjs");
  gateMod = await import("../harness/gate.mjs");
  themeMod = await import("../harness/theme.mjs");
  recordMod = await import("../harness/record.mjs");
});

const check = (pass) => async () => ({
  pass,
  counts: { textlint: pass ? 0 : 2, render: 0, consistency: pass ? 0 : 1, warnings: 0 },
  findings: pass ? [] : [{ category: "consistency", severity: "error", where: "リンク #a", message: "ページ内リンクの行き先がありません" }],
  rules: [
    { kind: "textlint", check: "textlint", name: "textlint の規則に違反しない", target: "本文 900 文字", empty: false, violations: pass ? 0 : 2 },
    { kind: "consistency", check: "anchors", name: "ページ内リンクの行き先がある", target: "リンク 3 件", empty: false, violations: pass ? 0 : 1 },
    { kind: "consistency", check: "totals", name: "作成エージェントが合計と申告した行が、各行の和と一致する", target: "申告 0 列", empty: true, violations: 0 },
  ],
  viewports: {},
  examined: null,
});
const verify = (id, pass, source) => gateMod.gate(id, { mechanical: check(pass), source });

function newRun({ confirm = true, ...opts } = {}) {
  const state = lib.createRun({ slug: "t", ...opts });
  const dir = lib.runDir(state.id);
  fs.writeFileSync(path.join(dir, "premise.md"), "# テスト文書の題\n\n## 読者\n部門長。\n\n## 求める判断\n試行を承認するか。\n");
  if (confirm) gateMod.confirmPremise(state.id, "test");
  return { id: state.id, dir };
}
// テーマ入りの雛形に、本文を入れた文書。
const themedDoc = (body) => themeMod.scaffold().replace("<main>\n</main>", () => `<main>\n${body}\n</main>`);
const writeDraft = (dir, text) => fs.writeFileSync(path.join(dir, "report.html"), `<html><body>${text}</body></html>`);
// 査読エージェントの代わりに、査読中の控えへ review.json を書く。
function writeReview(id, scores, { findings = [], extra = {} } = {}) {
  const data = {
    scores: { fit: scores, evidence: scores, logic: scores, usefulness: scores, audience: scores, visual: scores },
    findings,
    summary: "テスト",
    ...extra,
  };
  fs.writeFileSync(path.join(lib.versionDir(id, lib.PENDING), "review.json"), JSON.stringify(data));
}
const should = { findings: [{ severity: "should", where: "2章", problem: "一般論", fix: "具体例にする" }] };
const types = (id) => lib.readLog(id).map((e) => e.type);
const version = (id) => lib.readState(id).v;


test("番号は、文書が止まった場所で決まる: 0.1 → 1.0 → 1.1 → 2.0。機械検査に違反がある文書は、バージョンにならない", async () => {
  const { id, dir } = newRun({ maxReviewFix: 3 });
  writeDraft(dir, "d1");
  const r1 = await verify(id, false);
  assert.equal(r1.stage, "autofix-mechanical");
  assert.match(r1.message, /機械検査で違反が見つかりました\(文章 2 件、表示 0 件、テーマ 0 件、整合 1 件\)。違反のある文書は、バージョンになりません。自動修正してください。[^]*ページ内リンクの行き先がありません/);
  assert.equal(version(id), null, "違反のある文書は、バージョンにならない");
  assert.equal(lib.readState(id).seq, 0);

  writeDraft(dir, "d2");
  assert.equal((await verify(id, true)).stage, "review");
  assert.equal(version(id), lib.PENDING, "査読の結果が出るまで番号は決まらない");
  writeReview(id, 3, should);
  const r2 = await verify(id, true);
  assert.equal(r2.stage, "autofix-review");
  assert.match(r2.message, /バージョン 0\.1: 機械検査は違反なしでしたが、査読で不合格です/);
  assert.equal(version(id), "0.1", "査読で止まると2桁目");

  writeDraft(dir, "d3");
  assert.equal((await verify(id, false)).stage, "autofix-mechanical");
  assert.equal(version(id), "0.1", "違反のある文書では、番号は進まない");

  writeDraft(dir, "d4");
  await verify(id, true);
  writeReview(id, 4);
  const h = await verify(id, true);
  assert.equal(h.stage, "handoff");
  assert.match(h.message, /バージョン 1\.0: 機械検査は違反なし、査読は合格.*依頼者に引き渡します/);
  assert.equal(version(id), "1.0", "依頼者に引き渡すと1桁目。2桁目は0に戻る");

  gateMod.recordVerdict(id, "reject", "結論を先に");
  writeDraft(dir, "d5");
  await verify(id, true);
  writeReview(id, 3, should);
  await verify(id, true);
  assert.equal(version(id), "1.1");
  writeDraft(dir, "d6");
  await verify(id, true);
  writeReview(id, 5);
  await verify(id, true);
  assert.equal(version(id), "2.0");

  const versions = lib.readLog(id).filter((e) => e.type === "version").map((e) => `${e.v}:${e.reached}`);
  assert.deepEqual(versions, ["0.1:review", "1.0:requester", "1.1:review", "2.0:requester"]);
  for (const v of ["0.1", "1.0", "1.1", "2.0"]) assert.ok(fs.existsSync(path.join(dir, "versions", v, "report.html")), v);
  assert.deepEqual(fs.readdirSync(path.join(dir, "versions")).sort(), ["0.1", "1.0", "1.1", "2.0"]);
  assert.ok(fs.existsSync(path.join(dir, "versions", "0.1", "review.json")), "査読の結果は、そのバージョンの控えと一緒に残る");
  // 違反があって受け付けなかった検査は、ドラフトの検査と同じ1点として残る。
  assert.deepEqual(lib.readLog(id).filter((e) => e.type === "draft").map((e) => [e.at, e.counts.textlint]), [["verify", 2], ["verify", 2]]);
});


test("機械検査の違反は自動修正に回す。同じ内容を検証にかけ直しても、検査の記録は増えない", async () => {
  const { id, dir } = newRun();
  assert.equal((await verify(id, true)).stage, "draft");
  writeDraft(dir, "d1");
  assert.equal((await verify(id, false)).stage, "autofix-mechanical");
  const again = await verify(id, false);
  assert.equal(again.stage, "autofix-mechanical");
  assert.match(again.message, /あと 5 回で消えなければ/);
  assert.equal(version(id), null);
  assert.equal(lib.readState(id).fixes.mechanical, 1);
  assert.deepEqual(types(id), ["start", "premise", "draft"]);
  assert.ok(!fs.existsSync(path.join(dir, "versions", lib.PENDING)));
});

test("引き渡しから承認まで", async () => {
  const { id, dir } = newRun();
  writeDraft(dir, "d1");
  await verify(id, true);
  writeReview(id, 4);
  const handoff = await verify(id, true);
  assert.equal(handoff.stage, "handoff");
  assert.equal(handoff.allow, false);
  assert.match(handoff.message, /AskUserQuestion で依頼者の判定を尋ねる。質問は「バージョン 1\.0 を承認しますか\?」[^]*「承認」[^]*「却下」[^]*「中止」[^]*知らせが返らない場合[^]*だけ[^]*verdict approve\|reject\|abandon/);
  // 引き渡しを伝えた後は、終了を止めない。
  assert.equal((await verify(id, true, "stop")).allow, true);
  assert.ok(fs.existsSync(path.join(dir, "record.html")));

  gateMod.recordVerdict(id, "approve", "よい");
  assert.equal(lib.readState(id).status, "approved");
  assert.equal((await verify(id, true)).allow, true);
  const verdict = lib.readLog(id).find((e) => e.type === "verdict");
  assert.equal(verdict.v, "1.0");
  assert.equal(verdict.reviewPassed, true);
});

test("却下には理由が要る。却下に対応するまで通さない", async () => {
  const { id, dir } = newRun({ review: "off" });
  writeDraft(dir, "d1");
  assert.equal((await verify(id, true)).stage, "handoff");
  assert.throws(() => gateMod.recordVerdict(id, "reject", ""), /コメント/);
  gateMod.recordVerdict(id, "reject", "数値を揃える");
  assert.equal((await verify(id, true)).stage, "rejected");
  writeDraft(dir, "d2");
  const ok = await verify(id, true);
  assert.match(ok.message, /バージョン 2\.0: 機械検査は違反なし、査読はなし。依頼者に引き渡します/);
  assert.equal(lib.readState(id).status, "awaiting_approval");
});

test("査読の合否は、査読エージェントの申告ではなく採点から計算する", async () => {
  const { id, dir } = newRun();
  writeDraft(dir, "d1");
  await verify(id, true);
  writeReview(id, 2, { findings: [{ severity: "should", where: "全体", problem: "薄い", fix: "具体例を足す" }], extra: { pass: true, verdict: "PASS" } });
  assert.equal((await verify(id, true)).stage, "autofix-review");
  assert.equal(lib.readState(id).review.pass, false);
});

test("不備のある review.json は取り込まない", async () => {
  const { id, dir } = newRun();
  writeDraft(dir, "d1");
  await verify(id, true);
  fs.writeFileSync(path.join(lib.versionDir(id, lib.PENDING), "review.json"), JSON.stringify({ scores: { fit: 9 } }));
  const got = gateMod.ingestReview(id);
  assert.equal(got.ok, false);
  assert.ok(got.errors.some((e) => e.includes("scores.fit")));
  assert.ok(got.errors.some((e) => e.includes("scores.evidence")));
  assert.equal((await verify(id, true)).stage, "review");
  writeReview(id, 4, { findings: [{ where: "2章", problem: "x", fix: "y" }] });
  assert.ok(gateMod.ingestReview(id).errors.some((e) => e.includes("severity")), "severity のない指摘");
});

test("査読の結果を待たずに書き換えた文書には、番号を付けない", async () => {
  const { id, dir } = newRun();
  writeDraft(dir, "d1");
  assert.equal((await verify(id, true)).stage, "review");
  writeDraft(dir, "d2");
  assert.equal((await verify(id, true)).stage, "review");
  writeReview(id, 4);
  await verify(id, true);
  assert.equal(version(id), "1.0");
  assert.deepEqual(types(id).filter((t) => t !== "start" && t !== "premise"), ["mechanical", "discarded", "mechanical", "review", "version"]);
});

test("査読の不合格は、依頼者が選んだ回数まで自動修正する。機械検査の違反は、その回数に数えない", async () => {
  const { id, dir } = newRun({ maxReviewFix: 1 });
  // 機械検査で2回止まっても、査読の枠は減らない。
  writeDraft(dir, "d1");
  assert.equal((await verify(id, false)).stage, "autofix-mechanical");
  writeDraft(dir, "d2");
  assert.equal((await verify(id, false)).stage, "autofix-mechanical");
  writeDraft(dir, "d3");
  await verify(id, true);
  writeReview(id, 3, should);
  const fix = await verify(id, true);
  assert.equal(fix.stage, "autofix-review");
  assert.match(fix.message, /査読の不合格による自動修正は、この回を含めて残り 1 回/);
  assert.equal(version(id), "0.1");

  writeDraft(dir, "d4");
  await verify(id, true);
  writeReview(id, 3, should);
  const r = await verify(id, true);
  assert.equal(r.stage, "handoff");
  assert.match(r.message, /査読の不合格による自動修正の上限\(1 回\)に達しました。査読が不合格のまま\(機械検査は違反なし、査読は不合格\(平均 3、修正必須 0 件、修正推奨 1 件\)\)、バージョン 1\.0 として依頼者に引き渡し/);
  assert.equal(lib.readState(id).status, "escalated");
  assert.equal(lib.readLog(id).find((e) => e.type === "version" && e.v === "1.0").limit, "review");

  // 回数は引き渡しごとに数え直す。
  gateMod.recordVerdict(id, "reject", "具体例を足す");
  writeDraft(dir, "d5");
  await verify(id, true);
  writeReview(id, 3, should);
  assert.equal((await verify(id, true)).stage, "autofix-review");
  assert.equal(version(id), "1.1");
});

test("機械検査の違反は、なくなるまで自動修正する。安全弁の回数に達したら、違反が残ったまま引き渡す", async () => {
  const { id, dir } = newRun({ maxReviewFix: 0, review: "off" });
  const max = lib.loadConfig().maxMechanicalFix;
  for (let i = 1; i <= max; i++) {
    writeDraft(dir, `d${i}`);
    const r = await verify(id, false);
    assert.equal(r.stage, "autofix-mechanical", `${i} 回目`);
    assert.equal(version(id), null);
  }
  writeDraft(dir, "last");
  const r = await verify(id, false);
  assert.equal(r.stage, "handoff");
  assert.match(r.message, new RegExp(`機械検査の違反が、自動修正を ${max} 回しても残っています。違反が残ったまま\\(機械検査は違反 3 件、査読はなし\\)、バージョン 1\\.0 として依頼者に引き渡し`));
  assert.equal(lib.readState(id).status, "escalated");
  assert.equal((await verify(id, false, "stop")).allow, true);
  gateMod.recordVerdict(id, "approve", "このまま受け入れる");
  const verdict = lib.readLog(id).find((e) => e.type === "verdict");
  assert.equal(verdict.limitReached, true);
  assert.equal(verdict.mechanicalPassed, false);
  assert.equal(lib.readLog(id).find((e) => e.type === "version" && e.v === "1.0").limit, "mechanical");
  assert.deepEqual(fs.readdirSync(path.join(dir, "versions")), ["1.0"], "バージョンは、違反が残ったまま引き渡した1つだけ");
  // 上限に達したことは、依頼者の列ではなく、機械検査の列に出す。
  const cells = fs.readFileSync(path.join(dir, "record.html"), "utf8").match(/<th scope="row" class="ver">1\.0<\/th>([^]*?)<\/tr>/)[1].split("<td").slice(1);
  assert.deepEqual(cells.map((c) => c.includes('<span class="chip">自動修正の上限</span>')), [false, true, false, false]);
});

test("引き渡したバージョンは、依頼者の判定が出るまで動かさない", async () => {
  const { id, dir } = newRun({ maxReviewFix: 0, review: "off" });
  writeDraft(dir, "d1");
  assert.equal((await verify(id, true)).stage, "handoff");
  writeDraft(dir, "d2");
  const r = await verify(id, true);
  assert.equal(r.stage, "frozen");
  assert.equal(r.allow, false);
  assert.equal(version(id), "1.0");
});

test("Stop hook が同じ理由で止め続けたら解除する", async () => {
  const { id, dir } = newRun({ review: "off" });
  writeDraft(dir, "d1");
  for (let i = 0; i < 3; i++) assert.equal((await verify(id, false, "stop")).allow, false);
  const r = await verify(id, false, "stop");
  assert.equal(r.allow, true);
  assert.equal(r.stage, "stalled");
});

test("引き渡す前は、依頼者の判定を記録できない", () => {
  const { id } = newRun();
  assert.throws(() => gateMod.recordVerdict(id, "approve"), /判定を記録できません/);
});

test("採点が足りていても「修正必須」の指摘があれば査読は不合格。自律なら自動修正、示唆ならそのまま引き渡す", async () => {
  const must = { findings: [{ severity: "must", where: "3章", problem: "手順どおりにやると動かない", fix: "前提を書く" }] };
  const a = newRun();
  writeDraft(a.dir, "d1");
  await verify(a.id, true);
  writeReview(a.id, 5, must);
  const r = await verify(a.id, true);
  assert.equal(r.stage, "autofix-review");
  assert.match(r.message, /修正必須/);

  const b = newRun({ review: "advisory" });
  writeDraft(b.dir, "d1");
  assert.equal((await verify(b.id, true)).stage, "review");
  writeReview(b.id, 5, must);
  const h = await verify(b.id, true);
  assert.equal(h.stage, "handoff");
  assert.match(h.message, /バージョン 1\.0: 機械検査は違反なし、査読は不合格.*示唆/);
  assert.match(h.message, /手順どおりにやると動かない/);
  assert.equal(lib.readState(b.id).status, "awaiting_approval");
  gateMod.recordVerdict(b.id, "approve", "");
  assert.equal(lib.readLog(b.id).find((e) => e.type === "verdict").reviewPassed, false);
});

test("依頼者が前提を確認するまで通さない。確認後に premise.md が変わったら確認し直し", async () => {
  const { id, dir } = newRun({ confirm: false, review: "off" });
  writeDraft(dir, "d1");
  const r = await verify(id, true);
  assert.equal(r.stage, "premise");
  assert.match(r.message, /まだ依頼者が確認していません/);
  assert.equal(lib.readState(id).seq, 0);

  gateMod.confirmPremise(id, "test");
  assert.equal((await verify(id, true)).stage, "handoff");

  fs.appendFileSync(path.join(dir, "premise.md"), "読者を変更\n");
  const again = await verify(id, true);
  assert.equal(again.stage, "premise");
  assert.match(again.message, /確認の後に変わっています/);
});

test("前提には題が要る。査読エージェントに渡すのは、前提と文書だけ", async () => {
  const { id, dir } = newRun({ confirm: false });
  fs.writeFileSync(path.join(dir, "premise.md"), "読者: 部門長。\n");
  writeDraft(dir, "d1");
  const r = await verify(id, true);
  assert.equal(r.stage, "premise-missing");
  assert.match(r.message, /# 題/);

  fs.writeFileSync(path.join(dir, "premise.md"), "# 題\n\n読者: 部門長。\n");
  gateMod.confirmPremise(id, "test");
  const review = await verify(id, true);
  assert.equal(review.stage, "review");
  assert.match(review.message, /premise\.md/);
  assert.ok(!review.message.includes("request.md"), "依頼の原文は、査読の物差しにしない");
});

test("作成記録: 履歴は1つの表で、機械検査と査読を別の列に出す", async () => {
  const { id, dir } = newRun({ maxReviewFix: 2 });
  fs.writeFileSync(path.join(dir, "request.md"), "テスト依頼\n");
  writeDraft(dir, "d1");
  await verify(id, false);
  writeDraft(dir, "d2");
  await verify(id, true);
  writeReview(id, 3, should);
  await verify(id, true);
  writeDraft(dir, "d3");
  await verify(id, true);
  writeReview(id, 4);
  await verify(id, true);
  const html = fs.readFileSync(path.join(dir, "record.html"), "utf8");
  for (const word of ["バージョンの履歴", "機械検査の違反件数", "査読の採点", "機械検査の規則と結果", "バージョンごとの詳細", "検査 2 回、3 → 0 件", "不合格 3.00", "合格 4.00", "対象なし", "3 以上", "4.0 以上"]) {
    assert.ok(html.includes(word), word);
  }
  for (const word of ["全実行の集計", "自動検査", "差し戻し", "読者評価", "書き手", "検証 0", "検証ごと", "決定論的", "AI の判断", "人の判断", "申告に基づく照合", "ドラフトの機械検査", "検証時", "依頼者.査読.機械検査", 'class="note"']) assert.ok(!html.includes(word), `使わないもの: ${word}`);
  // 冒頭の数字は、引き渡したバージョンの結果と、そこまでの累計。機械検査と査読の回数は足さない。
  const tiles = [...html.matchAll(/<div class="tile">([^]*?)<\/div>\s*(?=<div class="tile">|<\/div>)/g)].map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
  assert.deepEqual(tiles, ["引き渡したバージョン 1.0 全 2 バージョン", "機械検査 違反なし 検査 3 回、違反あり 1 回", "査読 合格 平均 4.00、自動修正 1 回", "依頼者の判定 —"]);
  // 引き渡した文書へのリンクは題のすぐ下に置き、別のタブで開く。
  assert.ok(html.includes('</h1>\n<a class="open" href="versions/1.0/report.html" target="_blank" rel="noopener">文書を開く<span aria-hidden="true">↗</span></a>'));
  assert.equal((html.match(/href="versions\/[^"]+\/report\.html"(?! target="_blank" rel="noopener")/g) || []).length, 0);
  // 違反件数のグラフは、機械検査の種類ごとに段を分ける。
  assert.deepEqual([...html.matchAll(/<text class="panel"[^>]*>([^<]+)</g)].map((m) => m[1]), ["文章", "表示", "テーマ", "整合"]);
  assert.ok(!html.includes("機械検査(文章)の違反件数"));
  // 履歴の行は文書だけ。1行が1つのバージョン。
  const ledger = html.slice(html.indexOf('<table class="ledger">'), html.indexOf("</table>", html.indexOf('<table class="ledger">')));
  assert.equal(ledger.split("<tr>").length - 1, 1 + 2, "見出し1行と、バージョン2行");
  for (const v of ["0.1", "1.0"]) assert.ok(ledger.includes(`<th scope="row" class="ver">${v}</th>`), v);
  assert.ok(ledger.includes('<span class="unit">依頼者.査読</span>'));
  assert.equal((ledger.match(/<th[ >]/g) || []).length, 5 + 2, "列は、バージョン、時刻、機械検査、査読、依頼者");
  // 文章と呼べるのは、依頼文、査読エージェントの講評と指摘、依頼者のコメントだけ。それ以外に段落を置かない。
  const paragraphs = (html.slice(html.indexOf("<main>")).match(/<p[ >][^]*?<\/p>/g) || []).filter((p) => !p.includes("report.html"));
  assert.deepEqual(paragraphs.map((p) => p.replace(/<[^>]+>/g, "")), ["テスト", "テスト"]);
  // 題は前提から取る。依頼の原文は、リンクだけ。
  assert.ok(html.includes("<h1>テスト文書の題</h1>"));
  assert.ok(!html.includes("テスト依頼"));
  assert.ok(html.includes('<a href="request.md">request.md</a>'));
});

test("却下のコメントは、原文のまま査読エージェントに渡す", async () => {
  const { id, dir } = newRun();
  writeDraft(dir, "d1");
  const first = await verify(id, true);
  assert.match(first.message, /次の3つのパスだけ/);
  assert.ok(!first.message.includes("rejections.md"));
  assert.ok(!fs.existsSync(path.join(dir, "rejections.md")), "却下がなければ作らない");
  writeReview(id, 4);
  await verify(id, true);
  gateMod.recordVerdict(id, "reject", "示唆は、三類型それぞれ端的な一文を体言止めで書くこと", "dialog");
  writeDraft(dir, "d2");
  const second = await verify(id, true);
  assert.equal(second.stage, "review");
  assert.match(second.message, /次の4つのパスだけ[^]*premise\.md\n- 依頼者の却下のコメント: .*rejections\.md\n- 査読する文書/);
  writeReview(id, 4);
  await verify(id, true);
  gateMod.recordVerdict(id, "reject", "図を1つ入れて", "prompt");
  writeDraft(dir, "d3");
  await verify(id, true);
  assert.equal(
    fs.readFileSync(path.join(dir, "rejections.md"), "utf8"),
    "# 依頼者の却下のコメント\n\n## バージョン 1.0 の却下\n\n示唆は、三類型それぞれ端的な一文を体言止めで書くこと\n\n## バージョン 2.0 の却下\n\n図を1つ入れて\n",
  );
});

test("依頼者への確認事項は、合否にも自動修正にも影響せず、引き渡しで依頼者に伝える", async () => {
  const confirmations = [{ where: "示唆の章", instruction: "体言止めの一文で書くこと", concern: "読者が次の作業を決められない" }];
  const a = newRun();
  writeDraft(a.dir, "d1");
  await verify(a.id, true);
  writeReview(a.id, 4, { extra: { confirmations } });
  const h = await verify(a.id, true);
  assert.equal(h.stage, "handoff", "確認事項があっても、採点が足りていれば合格");
  assert.match(h.message, /- \[査読・依頼者への確認事項\] 示唆の章: 「体言止めの一文で書くこと」に従った結果、読者が次の作業を決められない/);
  assert.match(h.message, /依頼者への確認事項は、指摘とは分けて、そのまま伝える。直すかどうかは、依頼者が決める。/);
  const html = fs.readFileSync(path.join(a.dir, "record.html"), "utf8");
  // 作成記録では、冒頭の数字のすぐ下、履歴の査読の欄、バージョンごとの詳細に出す。呼び名は、どこでも同じ。
  assert.ok(html.includes("<h3>依頼者への確認事項</h3><ul><li>示唆の章: 読者が次の作業を決められない"));
  assert.match(html, /合格 4\.00[^]{0,80}<span class="chip ask">依頼者への確認事項 1 件<\/span>/);
  assert.match(html, /<\/div>\n<section class="asks"><h2>依頼者への確認事項<span class="of">査読エージェントから、バージョン 1\.0、1 件<\/span><\/h2><ul><li><strong>示唆の章<\/strong>: 読者が次の作業を決められない<span class="quote">従った依頼者の言葉: 体言止めの一文で書くこと<\/span><\/li><\/ul><\/section>\n<section><h2>バージョンの履歴/);
  assert.ok(!html.includes("査読エージェントからの確認事項"));

  // 不合格のときは、指摘だけを直させる。
  const b = newRun();
  writeDraft(b.dir, "d1");
  await verify(b.id, true);
  writeReview(b.id, 3, { ...should, extra: { confirmations } });
  const fix = await verify(b.id, true);
  assert.equal(fix.stage, "autofix-review");
  assert.match(fix.message, /依頼者への確認事項が 1 件あります。これは直さず、引き渡しのときに依頼者に伝えます。/);

  // 形の不備は取り込まない。
  const c = newRun();
  writeDraft(c.dir, "d1");
  await verify(c.id, true);
  writeReview(c.id, 4, { extra: { confirmations: [{ where: "示唆の章" }] } });
  assert.ok(gateMod.ingestReview(c.id).errors.some((e) => e.includes("confirmations")));
});

test("プラグインの構成: 目録と hook の登録があり、Skill とハーネスのコマンドは置き場所を含めて書く", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.name, "docloop");
  const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks", "hooks.json"), "utf8")).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "PreToolUse", "Stop", "SubagentStop", "UserPromptSubmit"]);
  for (const entries of Object.values(hooks)) {
    for (const h of entries.flatMap((e) => e.hooks)) assert.ok(h.command.startsWith('node "${CLAUDE_PLUGIN_ROOT}/harness/hooks.mjs" '), h.command);
  }
  assert.ok(new RegExp(hooks.SubagentStop[0].matcher).test("docloop:doc-reviewer"));
  const skill = fs.readFileSync(path.join(root, "skills", "html-report", "SKILL.md"), "utf8");
  assert.ok(skill.includes('node "${CLAUDE_PLUGIN_ROOT}/harness/cli.mjs" verify'));
  assert.ok(!skill.includes("node harness/cli.mjs"));
  assert.ok(skill.includes("${CLAUDE_PLUGIN_ROOT}/skills/html-report/principles.md"));
  assert.ok(fs.existsSync(path.join(root, "skills", "html-report", "principles.md")));
  assert.ok(fs.existsSync(path.join(root, "agents", "doc-reviewer.md")));
  assert.ok(!fs.existsSync(path.join(root, ".claude", "settings.json")), "hook と許可は、プラグインの側だけに置く");
  // ハーネスが作成エージェントに伝えるコマンドも、置き場所を含む。
  const { id, dir } = newRun();
  writeDraft(dir, "d1");
  const r = await verify(id, false);
  assert.ok(r.message.includes(`${lib.CLI} verify`), r.message.slice(-200));
  assert.equal(lib.CLI, `node "${root.replace(/\\/g, "/")}/harness/cli.mjs"`);
});

test("置き場所と作業の場所は別: 記録は使っているプロジェクトの docloop-runs にでき、実行のないプロジェクトには何も作らない", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "docloop-project-"));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: project };
  delete env.DOCLOOP_RUNS;
  const run = (script, args, input) => spawnSync(process.execPath, [path.join(root, "harness", script), ...args], { cwd: project, env, input: input ? JSON.stringify(input) : undefined, encoding: "utf8" });
  // 実行がないプロジェクトでは、どの hook も何も作らず、何も返さない。
  const sessionId = `plugin-test-${Date.now()}`;
  for (const [event, input] of [
    ["prompt", { session_id: sessionId, prompt: "こんにちは" }],
    ["guard", { session_id: sessionId, tool_name: "Write", tool_input: { file_path: path.join(project, "a.txt") } }],
    ["post", { session_id: sessionId, tool_name: "Write", tool_input: { file_path: path.join(project, "a.txt") } }],
    ["stop", { session_id: sessionId }],
    ["subagent-stop", { session_id: sessionId, agent_type: "docloop:doc-reviewer" }],
  ]) {
    const r = run("hooks.mjs", [event], input);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", event);
  }
  assert.deepEqual(fs.readdirSync(project), []);
  const saved = path.join(os.tmpdir(), "docloop", ".prompts", `${sessionId}.json`);
  assert.equal(JSON.parse(fs.readFileSync(saved, "utf8")).text, "こんにちは");

  // 開始すると、プロジェクトの下に作業フォルダができる。依頼の原文は、控えた発言から入る。
  const started = run("cli.mjs", ["start", "--slug", "t"]);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /作業フォルダ: docloop-runs\/\d{8}-\d{6}-t/);
  assert.deepEqual(fs.readdirSync(project), ["docloop-runs"]);
  const id = fs.readFileSync(path.join(project, "docloop-runs", ".current"), "utf8").trim();
  run("hooks.mjs", ["post"], { session_id: sessionId, tool_name: "Bash", tool_input: { command: `${lib.CLI} start --slug t` } });
  assert.equal(fs.readFileSync(path.join(project, "docloop-runs", id, "request.md"), "utf8"), "こんにちは\n");
  assert.ok(!fs.existsSync(saved));
  assert.ok(fs.readFileSync(path.join(project, "docloop-runs", id, "report.html"), "utf8").includes("data-docloop-theme"));
});

function hook(event, input) {
  const r = spawnSync(process.execPath, [path.join(root, "harness", "hooks.mjs"), event], { input: JSON.stringify(input), encoding: "utf8", env: process.env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

test("hook: セッションの結び付け、記録の保護、査読エージェントの書き込み先、終了のブロック", async () => {
  const { id, dir } = newRun();
  const session = { session_id: "s1" };
  const write = (file, extra = {}) => ({ ...session, tool_name: "Write", tool_input: { file_path: file }, ...extra });

  // 結び付く前は、別の作業を邪魔しない。
  assert.equal(hook("guard", write(path.join(dir, "state.json"))), null);
  assert.equal(hook("stop", session), null);

  hook("post", { ...session, tool_name: "Bash", tool_input: { command: 'node harness/cli.mjs start "x"' } });
  assert.equal(lib.readState(id).sessionId, "s1");

  const denied = hook("guard", write(path.join(dir, "log.jsonl")));
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(hook("guard", write(path.join(dir, "versions", "0.1", "checks.json"))).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(hook("guard", write(path.join(dir, "rejections.md"))).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(hook("guard", write(path.join(dir, "versions", lib.PENDING, "review.json"))).hookSpecificOutput.permissionDecision, "deny", "作成エージェントは査読の結果を書けない");
  assert.equal(hook("guard", write(path.join(root, "docloop.config.json"))).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(hook("guard", write(path.join(dir, "report.html"))), null);
  assert.equal(hook("guard", write(path.join(dir, "premise.md"))), null);
  assert.equal(hook("guard", write(path.join(dir, "state.json"), { session_id: "other" })), null);

  for (const command of ['node harness/cli.mjs verdict approve "ok"', "node harness/cli.mjs confirm-premise", "node harness/cli.mjs pause", "node harness/cli.mjs configure --review off"]) {
    assert.equal(hook("guard", { ...session, tool_name: "Bash", tool_input: { command } }).hookSpecificOutput.permissionDecision, "ask", command);
  }
  // ハーネスのコマンド1つだけの呼び出しは、許可の確認を省く。ほかのコマンドとつないだものや、依頼者の決定を記録するものは省かない。
  const shell = (command, extra = {}) => hook("guard", { ...session, cwd: root, tool_name: "Bash", tool_input: { command }, ...extra });
  const abs = root.replace(/\\/g, "/") + "/harness/cli.mjs";
  for (const command of ["node harness/cli.mjs verify", `node "${abs}" verify`, `node "${abs}" start --slug t --review gate --max-review-fix 2`, `node '${abs}' open`]) {
    assert.equal(shell(command).hookSpecificOutput.permissionDecision, "allow", command);
  }
  for (const command of [`node "${abs}" verify && rm -rf x`, `node "${abs}" start "依頼文"`, `node "${abs}" verify; echo a`, "node other/cli.mjs verify", `node "${abs}" unknown`]) {
    assert.equal(shell(command), null, command);
  }
  assert.equal(shell(`node "${abs}" verdict approve`).hookSpecificOutput.permissionDecision, "ask");
  assert.equal(shell(`node "${abs}" verify`, { agent_type: "docloop:doc-reviewer" }), null, "サブエージェントには省かない");
  assert.equal(shell("node harness/cli.mjs verify", { cwd: os.tmpdir() }), null, "別の場所の cli.mjs は対象外");

  const blocked = hook("stop", session);
  assert.equal(blocked.decision, "block");
  assert.match(blocked.reason, /report\.html/);

  writeDraft(dir, "d1");
  await verify(id, true);
  // プラグインのサブエージェントは「プラグイン名:名前」で呼ばれる。
  for (const name of ["doc-reviewer", "docloop:doc-reviewer"]) {
    const asReviewer = (file) => write(file, { agent_type: name });
    assert.equal(hook("guard", asReviewer(path.join(lib.versionDir(id, lib.PENDING), "review.json"))), null);
    assert.equal(hook("guard", asReviewer(path.join(dir, "report.html"))).hookSpecificOutput.permissionDecision, "deny");
  }
});

test("hook: ドラフトの機械検査を記録する。同じ内容は二度数えない", () => {
  const { id, dir } = newRun({ review: "off" });
  const session = { session_id: "d1" };
  const report = path.join(dir, "report.html");
  const write = { ...session, tool_name: "Write", tool_input: { file_path: report } };
  // ハーネスが置いた雛形は、ドラフトとして数えない。title だけを埋めた状態も同じ。
  assert.equal(hook("post", write), null);
  fs.writeFileSync(report, themeMod.scaffold().replace("<title></title>", "<title>題だけ</title>"));
  assert.equal(hook("post", write), null);
  // 本文を書いたら、検証時と同じ機械検査の全種類にかける。
  fs.writeFileSync(report, themedDoc("<p>工数を削減することができると考えられます。</p>"));
  const fed = hook("post", write);
  assert.match(fed.hookSpecificOutput.additionalContext, /機械検査で 4 件の違反があります\(文章 1 件、表示 3 件、テーマ 0 件、整合 0 件\)/);
  assert.match(fed.hookSpecificOutput.additionalContext, /\[文章\].*冗長/);
  assert.match(fed.hookSpecificOutput.additionalContext, /\[表示\] body: h1 がありません/);
  assert.doesNotMatch(fed.hookSpecificOutput.additionalContext, /入れ直しました/);
  assert.equal(hook("post", write), null, "同じ内容は二度数えない");
  // シェル経由の書き換えも拾う。
  fs.writeFileSync(report, themedDoc("<p>工数を削減できます。</p>"));
  assert.match(hook("post", { ...session, tool_name: "Bash", tool_input: { command: "sed -i s/a/b/ report.html" } }).hookSpecificOutput.additionalContext, /文章 0 件、表示 3 件/);
  // テーマにない色は、ドラフトの段階で返る。
  fs.writeFileSync(report, themedDoc('<p style="color:#123456">色を直書きした文です。</p>'));
  assert.match(hook("post", write).hookSpecificOutput.additionalContext, /テーマ 2 件[^]*\[テーマ\] ライト、ダーク: テーマにない色 rgb\(18, 52, 86\)/);
  // テーマを消した書き換えは、ハーネスが入れ直して知らせる。
  fs.writeFileSync(report, '<html lang="ja"><head><style>.own{display:grid}</style></head><body><p>工数を削減できます。</p></body></html>');
  assert.match(hook("post", write).hookSpecificOutput.additionalContext, /ハーネスが theme\/theme\.css の内容を入れ直しました.*読み直して/);
  const restored = fs.readFileSync(report, "utf8");
  assert.equal(themeMod.themeIntact(restored), true);
  assert.ok(restored.includes("<p>工数を削減できます。</p>") && restored.indexOf("data-docloop-theme") < restored.indexOf(".own{"), "本文と追加の CSS は残り、テーマはその前に入る");
  const drafts = lib.readLog(id).filter((e) => e.type === "draft").map((d) => d.counts);
  assert.deepEqual(drafts.map((c) => c.textlint), [1, 0, 0, 0]);
  assert.deepEqual(drafts.map((c) => c.theme), [0, 0, 2, 0]);
});

test("hook: 査読エージェントの完了を待つ間は、終了を止めない", async () => {
  const { id, dir } = newRun();
  const session = { session_id: "w1" };
  hook("post", { ...session, tool_name: "Bash", tool_input: { command: "node harness/cli.mjs start --slug t" } });
  writeDraft(dir, "d1");
  const asked = await verify(id, true);
  assert.equal(asked.stage, "review");
  assert.match(asked.message, /doc-reviewer サブエージェントを起動し、完了の通知を待ってください。[^]*完了の通知が来たら、もう一度/);
  assert.ok(!/バックグラウンド/.test(asked.message));
  // 起動する前は、終了を止める。別のサブエージェントや、別のセッションの起動は数えない。
  assert.equal((await verify(id, true, "stop")).allow, false);
  const launch = (type) => ({ ...session, tool_name: "Agent", tool_input: { subagent_type: type, prompt: "p" } });
  hook("post", launch("Explore"));
  hook("post", { ...launch("doc-reviewer"), session_id: "other" });
  assert.equal((await verify(id, true, "stop")).allow, false);
  // 査読エージェントを起動したら、完了を待つ間は止めない。verify を打てば、まだ査読がないことを返す。
  assert.equal(hook("post", launch("docloop:doc-reviewer")), null);
  const waiting = await verify(id, true, "stop");
  assert.equal(waiting.allow, true);
  assert.equal(waiting.stage, "review-wait");
  assert.equal((await verify(id, true)).stage, "review");
  // 結果を取り込んだら、先へ進む。
  writeReview(id, 4);
  assert.equal((await verify(id, true, "stop")).stage, "handoff");

  // 結果を受け取れないまま査読エージェントが終わったら、待つのをやめる。
  const b = newRun();
  hook("post", { ...session, tool_name: "Bash", tool_input: { command: "node harness/cli.mjs start --slug t" } });
  writeDraft(b.dir, "d1");
  await verify(b.id, true);
  hook("post", launch("doc-reviewer"));
  assert.equal((await verify(b.id, true, "stop")).allow, true);
  for (let i = 0; i < 4; i++) hook("subagent-stop", { agent_type: "doc-reviewer" });
  assert.equal((await verify(b.id, true, "stop")).allow, false);
});

test("hook: 依頼者の判定は、選択肢への回答から直接記録する", async () => {
  const session = { session_id: "v1" };
  const handed = async () => {
    const run = newRun({ review: "off" });
    hook("post", { ...session, tool_name: "Bash", tool_input: { command: "node harness/cli.mjs start --slug t" } });
    writeDraft(run.dir, "d1");
    assert.equal((await verify(run.id, true)).stage, "handoff");
    return run;
  };
  const question = "バージョン 1.0 を承認しますか?";
  const ask = (answers) => ({
    ...session,
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question, header: "判定", options: [{ label: "承認" }, { label: "却下" }, { label: "中止" }] }] },
    tool_response: { questions: [], answers },
  });
  const verdicts = (id) => lib.readLog(id).filter((e) => e.type === "verdict").map((e) => [e.verdict, e.comment, e.via, e.v]);

  // 承認。
  const a = await handed();
  assert.match(hook("post", ask({ [question]: "承認" })).hookSpecificOutput.additionalContext, /バージョン 1\.0 を承認。これが最終版です[^]*verdict コマンドは実行しない/);
  assert.equal(lib.readState(a.id).status, "approved");
  assert.deepEqual(verdicts(a.id), [["approve", "", "dialog", "1.0"]]);

  // 判定の質問でない回答と、別のセッションの回答は、判定にしない。
  const b = await handed();
  assert.equal(hook("post", ask({ "ほかに知りたいことは?": "承認" })), null);
  assert.equal(hook("post", { ...ask({ [question]: "承認" }), session_id: "other" }), null);
  assert.equal(lib.readState(b.id).status, "awaiting_approval");
  // その他の欄に書かれた文字は、却下のコメントとして、そのまま記録する。
  const typed = "3章の表を、費用の順に並べ替えて";
  assert.match(hook("post", ask({ [question]: typed })).hookSpecificOutput.additionalContext, /バージョン 1\.0 を却下[^]*依頼者のコメント: 「3章の表を、費用の順に並べ替えて」/);
  assert.deepEqual(verdicts(b.id), [["reject", typed, "dialog", "1.0"]]);
  assert.equal(lib.readState(b.id).status, "active");

  // 「却下」を選んだだけなら、次の発言を却下のコメントとして記録する。
  const c = await handed();
  assert.match(hook("post", ask({ [question]: "却下" })).hookSpecificOutput.additionalContext, /直したい点を依頼者に尋ねて、そこで止まってください/);
  assert.deepEqual(verdicts(c.id), []);
  assert.equal(hook("prompt", { ...session, prompt: "/help" }), null);
  assert.equal(hook("prompt", { session_id: "other", prompt: "別のセッションの発言" }), null);
  const said = "結論を冒頭に移して。\n数値は表にまとめる";
  assert.match(hook("prompt", { ...session, prompt: said }).hookSpecificOutput.additionalContext, /バージョン 1\.0 を却下/);
  assert.deepEqual(verdicts(c.id), [["reject", said, "prompt", "1.0"]]);
  // 記録した後の発言は、判定にしない。
  assert.equal(hook("prompt", { ...session, prompt: "ありがとう" }), null);
  assert.equal(verdicts(c.id).length, 1);

  // 中止。
  const d = await handed();
  hook("post", ask({ [question]: "中止" }));
  assert.equal(lib.readState(d.id).status, "abandoned");
  assert.deepEqual(verdicts(d.id), [["abandon", "", "dialog", "1.0"]]);
});

test("hook: 依頼の原文は、依頼者の発言から記録する", () => {
  const original = "/html-report --review off 来期の研修計画を、部門長に提案する。\n条件は次のとおり。\n- 予算は「300万円」まで";
  const a = newRun();
  // 発言の控えは、何も出力しない(出力すると、作成エージェントの文脈に入る)。
  assert.equal(hook("prompt", { session_id: "r1", prompt: original }), null);
  assert.equal(hook("guard", { session_id: "r1", tool_name: "Write", tool_input: { file_path: lib.promptFile("r1") } }).hookSpecificOutput.permissionDecision, "deny");
  hook("post", { session_id: "r1", tool_name: "Bash", tool_input: { command: 'node harness/cli.mjs start --slug t "来期の研修計画"' } });
  assert.equal(fs.readFileSync(path.join(a.dir, "request.md"), "utf8"), original.replace("/html-report ", "") + "\n");
  assert.equal(lib.readLog(a.id).find((e) => e.type === "request").via, "prompt");
  assert.ok(!fs.existsSync(lib.promptFile("r1")));
  // 記録は開始の1回だけ。後の発言で上書きしない。
  hook("prompt", { session_id: "r1", prompt: "やっぱり現場向けにして" });
  hook("post", { session_id: "r1", tool_name: "Bash", tool_input: { command: "node harness/cli.mjs verify" } });
  assert.match(fs.readFileSync(path.join(a.dir, "request.md"), "utf8"), /来期の研修計画を、部門長に提案する/);

  // 発言の控えがないときは、request.md を作らない。レポートの「依頼」は「—」になる。
  const b = newRun();
  hook("post", { session_id: "r2", tool_name: "Bash", tool_input: { command: "node harness/cli.mjs start --slug t" } });
  assert.ok(!fs.existsSync(path.join(b.dir, "request.md")));
  assert.equal(lib.readLog(b.id).find((e) => e.type === "request").via, "none");
  assert.match(recordMod.renderRecord(b.id), /<dt>依頼<\/dt><dd><span class="sub">—<\/span><\/dd>/);
});

test("hook: 選択肢への依頼者の回答から、前提の確認と進め方を記録する", () => {
  const { id } = newRun({ confirm: false });
  const session = { session_id: "q1" };
  hook("post", { ...session, tool_name: "Bash", tool_input: { command: 'node harness/cli.mjs start "x"' } });
  const ask = (answers, shape = "map") => ({
    ...session,
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ header: "前提の確認", options: [{ label: "この前提で進める" }, { label: "前提を直す" }] }] },
    tool_response: shape === "map" ? { questions: [], answers } : `User has answered your questions: ${Object.entries(answers).map(([q, a]) => `"${q}"="${a}"`).join(", ")}`,
  });

  // 「前提を直す」では確認にならない。選択肢の一覧に文言が含まれていても、答えだけを見る。
  assert.equal(hook("post", ask({ "この前提で書き始めてよいですか?": "前提を直す" })), null);
  assert.equal(lib.readState(id).premise, null);
  // 別のセッションの回答は反映しない。
  hook("post", { ...ask({ q: "この前提で進める" }), session_id: "other" });
  assert.equal(lib.readState(id).premise, null);

  const fed = hook("post", ask({ "この前提で書き始めてよいですか?": "この前提で進める", "どう使いますか?": "自律・1回まで" }));
  assert.match(fed.hookSpecificOutput.additionalContext, /前提: 依頼者が確認済み/);
  const s = lib.readState(id);
  assert.ok(s.premise && s.premise.via === "dialog");
  assert.equal(s.reviewMode, "gate");
  assert.equal(s.maxReviewFix, 1);

  // 結果が文字列で返る形でも拾える。
  const b = newRun({ confirm: false });
  hook("post", { ...session, tool_name: "Bash", tool_input: { command: "node harness/cli.mjs resume" } });
  hook("post", ask({ "この前提で書き始めてよいですか?": "この前提で進める", "どう使いますか?": "なし" }, "string"));
  const t = lib.readState(b.id);
  assert.ok(t.premise);
  assert.equal(t.reviewMode, "off");
});

test("テーマ: 開始時に雛形を置く。雛形のままでは検証に進まない", async () => {
  const { id, dir } = newRun({ review: "off" });
  const report = path.join(dir, "report.html");
  assert.equal(themeMod.themeIntact(fs.readFileSync(report, "utf8")), true);
  const r = await verify(id, true);
  assert.equal(r.stage, "draft");
  assert.match(r.message, /雛形のまま/);
  fs.writeFileSync(report, themeMod.scaffold().replace("<title></title>", "<title>題だけ</title>"));
  assert.equal((await verify(id, true)).stage, "draft", "title だけを埋めた状態も、雛形のまま");
  assert.equal(lib.readState(id).seq, 0);
});

test("hook: テーマを消す書き込みは拒否しない。テーマの値を書き換えても、書き込みの直後に元へ戻る。実行中は theme/ を変えられない", () => {
  const { id, dir } = newRun({ review: "off" });
  const session = { session_id: "t1" };
  const report = path.join(dir, "report.html");
  hook("post", { ...session, tool_name: "Bash", tool_input: { command: 'node harness/cli.mjs start "x"' } });
  const guard = (tool, file, tool_input = {}) => hook("guard", { ...session, tool_name: tool, tool_input: { file_path: file, ...tool_input } });
  assert.equal(guard("Write", report, { content: "<html><head></head><body><p>本文です。</p></body></html>" }), null, "テーマのない全文の書き込みも通す");
  assert.equal(guard("Edit", report, { old_string: "--radius: 0.625rem;", new_string: "--radius: 0;" }), null);
  fs.writeFileSync(report, themedDoc("<p>本文です。</p>").replace("--radius: 0.625rem;", "--radius: 0;"));
  const fed = hook("post", { ...session, tool_name: "Edit", tool_input: { file_path: report } });
  assert.match(fed.hookSpecificOutput.additionalContext, /入れ直しました/);
  assert.equal(fs.readFileSync(report, "utf8"), themedDoc("<p>本文です。</p>"));
  assert.equal(guard("Edit", path.join(root, "theme", "theme.css"), { old_string: "a", new_string: "b" }).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(lib.readState(id).sessionId, "t1");
});
