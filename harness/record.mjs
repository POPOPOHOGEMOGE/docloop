// 作成記録。1回の実行について、ハーネスの記録(log.jsonl と versions/ の checks.json)から HTML を作る。
// 画面に出すのは、見出し、項目名、記録の値だけ。説明文や注記は置かない。読み方の説明が要るなら、見出しか項目名のほうを直す。
import fs from "node:fs";
import path from "node:path";
import { CHECK_KINDS, CRITERIA, PENDING, REVIEW_MODES, loadConfig, premiseTitle, readLog, readState, runDir } from "./lib.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const VERDICTS = { approve: "承認", reject: "却下", abandon: "打ち切り" };
const SEVERITY = { must: "修正必須", should: "修正推奨" };
const kindLabel = (id) => (CHECK_KINDS.find((k) => k.id === id) || {}).label || id;
const violations = (counts) => CHECK_KINDS.reduce((a, k) => a + (counts[k.id] || 0), 0);
// ドラフトの機械検査の、種類ごとの違反件数。全種類を検査するようになる前の記録は、文章の件数だけを持つ。
const draftCounts = (e) => e.counts || { textlint: e.errors };
const time = (ts) => new Date(ts).toLocaleTimeString("ja-JP", { hour12: false });
const dateTime = (ts) => new Date(ts).toLocaleString("ja-JP", { hour12: false });

// 結果の印。色だけに頼らず、記号と言葉を必ず添える。sub は、その結果の内訳。
const mark = (kind, text, sub = "") =>
  `<span class="mark ${kind}"><i>${{ good: "✓", bad: "✕", none: "–" }[kind]}</i>${esc(text)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ""}`;
// 依頼者のコメント。判定の名前を繰り返しただけのもの(「承認」など)は出さない。
const comment = (h) => (h.comment && h.comment.trim() !== VERDICTS[h.verdict] ? h.comment.trim() : "");
const dash = '<span class="sub">—</span>';

// 検証にかけた文書を、起きた順に並べる。番号が決まったものがバージョン。
// drafts は、その文書を検証にかけるまでの、ドラフトの機械検査の違反件数。
function collect(id) {
  const state = readState(id);
  const log = readLog(id);
  const dir = runDir(id);
  const docs = [];
  let drafts = [];
  for (const m of log) {
    if (m.type === "draft") drafts.push(violations(draftCounts(m)));
    if (m.type !== "mechanical") continue;
    const ver = log.find((e) => e.type === "version" && e.seq === m.seq) || null;
    const discarded = log.some((e) => e.type === "discarded" && e.seq === m.seq);
    const waiting = !ver && !discarded && state.pending && state.seq === m.seq;
    const folder = ver ? `versions/${ver.v}` : waiting ? `versions/${PENDING}` : null;
    const checksFile = folder ? path.join(dir, folder, "checks.json") : null;
    docs.push({
      seq: m.seq,
      ts: m.ts,
      v: ver ? ver.v : null,
      name: ver ? `バージョン ${ver.v}` : waiting ? "査読中の文書" : "番号のない文書",
      folder,
      reached: ver ? ver.reached : null,
      limit: (ver && ver.limit) || null,
      waiting,
      drafts,
      mechanical: m,
      checks: checksFile && fs.existsSync(checksFile) ? JSON.parse(fs.readFileSync(checksFile, "utf8")) : null,
      review: log.filter((e) => e.type === "review" && e.seq === m.seq).pop() || null,
      verdicts: ver ? log.filter((e) => e.type === "verdict" && e.v === ver.v) : [],
    });
    drafts = [];
  }
  return { state, log, dir, docs, openDrafts: drafts };
}

// その文書に至るまでの機械検査の回数と、違反件数の最初と最後。
const checksText = (series) => `検査 ${series.length} 回${series.length > 1 && series[0] !== series[series.length - 1] ? `、${series[0]} → ${series[series.length - 1]} 件` : ""}`;

// 履歴の1行は、1つのバージョン。列は関門の順(機械検査、査読、依頼者)で、進まなかった関門は「—」。
// 機械検査の列には、そのバージョンに至るまでの検査(ドラフトの検査を含む)の回数を添える。
function ledgerRow(d) {
  const c = d.mechanical.counts;
  const n = violations(c);
  const kinds = CHECK_KINDS.filter((k) => c[k.id]).map((k) => `${k.label} ${c[k.id]}`);
  const checked = checksText([...d.drafts, n]);
  const mech = n === 0 ? mark("good", "違反なし", checked) : mark(d.mechanical.pass ? "good" : "bad", `違反 ${n} 件`, [...kinds, ...(d.mechanical.pass ? ["許容内"] : []), checked].join("、"));
  // 自動修正の上限に達して引き渡したことは、上限に達した関門の列に出す。
  const limit = (where) => (d.limit === where ? '<span class="chip">自動修正の上限</span>' : "");
  const r = d.review;
  const review = r ? mark(r.pass ? "good" : "bad", `${r.pass ? "合格" : "不合格"} ${r.average.toFixed(2)}`, r.must ? `修正必須 ${r.must} 件` : "") + ((r.confirmations || []).length ? `<span class="chip ask">依頼者への確認事項 ${r.confirmations.length} 件</span>` : "") + limit("review") : d.waiting && d.mechanical.pass ? '<span class="sub">査読中</span>' : dash;
  let requester = dash;
  if (d.reached === "requester") {
    const verdict = d.verdicts[d.verdicts.length - 1];
    const kind = { approve: "good", reject: "bad", abandon: "none" };
    requester = `${verdict ? `${mark(kind[verdict.verdict], VERDICTS[verdict.verdict])}${comment(verdict) ? `<span class="said">${esc(comment(verdict))}</span>` : ""}` : '<span class="sub">判定待ち</span>'}`;
  }
  return `<tr><th scope="row" class="ver">${d.v ? esc(d.v) : dash}</th><td class="num">${esc(time(d.ts))}</td><td>${mech}${limit("mechanical")}</td><td>${review}</td><td class="wrap">${requester}</td></tr>`;
}

function ledger(docs, openDrafts) {
  const rows = docs.map(ledgerRow);
  if (openDrafts.length) rows.push(`<tr><th scope="row" class="ver"><span class="sub">ドラフト</span></th><td></td><td>${mark(openDrafts[openDrafts.length - 1] ? "bad" : "good", openDrafts[openDrafts.length - 1] ? `違反 ${openDrafts[openDrafts.length - 1]} 件` : "違反なし", checksText(openDrafts))}</td><td>${dash}</td><td>${dash}</td></tr>`);
  return `<div class="scroll"><table class="ledger"><thead><tr><th>バージョン<span class="unit">依頼者.査読</span></th><th class="num">時刻</th><th>機械検査</th><th>査読</th><th>依頼者</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

// 目盛りが4等分で整数になる上限を選ぶ。
function niceMax(v) {
  for (let pow = 1; ; pow *= 10) {
    for (const step of [1, 2, 3, 5]) if (v <= step * pow * 4) return step * pow * 4;
  }
}

// 機械検査の違反件数を、検査のたびに1点ずつ並べる。ドラフトの検査も検証時の検査も、同じ規則の件数。
// 種類ごとに段を分け、縦の目盛りは全段で同じにする。検証にかけた点には、バージョンの番号を添える。
function violationsChart(log, docs) {
  const events = [];
  for (const e of log) {
    if (e.type === "draft") events.push({ counts: draftCounts(e), doc: null });
    if (e.type === "mechanical") events.push({ counts: e.counts, doc: docs.find((d) => d.seq === e.seq) });
  }
  if (events.length < 2) return "";
  const value = (e, k) => (typeof e.counts[k.id] === "number" ? e.counts[k.id] : null);
  const W = 560, left = 64, right = 16, top = 44, panelH = 46, gap = 20, bottom = 28;
  const H = top + CHECK_KINDS.length * panelH + (CHECK_KINDS.length - 1) * gap + bottom;
  const plotW = W - left - right;
  const max = niceMax(Math.max(1, ...events.flatMap((e) => CHECK_KINDS.map((k) => value(e, k) || 0))));
  const band = plotW / events.length;
  const x = (i) => left + band * i + band / 2;
  const floor = top + CHECK_KINDS.length * panelH + (CHECK_KINDS.length - 1) * gap;
  let svg = "";
  let nth = 0;
  events.forEach((e, i) => {
    if (!e.doc || !e.doc.v) return;
    const row = nth++ % 2; // 隣り合う番号が重ならないよう、2段に振り分ける
    svg += `<line class="ref" x1="${x(i)}" x2="${x(i)}" y1="${top - 8 - row * 15}" y2="${floor}"/><text class="tick" x="${x(i)}" y="${top - 12 - row * 15}" text-anchor="middle">${esc(e.doc.v)}</text>`;
  });
  CHECK_KINDS.forEach((k, p) => {
    const base = top + p * (panelH + gap) + panelH;
    const y = (v) => base - (v / max) * (panelH - 8);
    svg += `<text class="panel" x="0" y="${base - panelH / 2 + 4}">${esc(k.label)}</text>`;
    svg += `<line class="grid" x1="${left}" x2="${W - right}" y1="${y(max)}" y2="${y(max)}"/><text class="tick" x="${left - 8}" y="${y(max) + 4}" text-anchor="end">${max}</text>`;
    svg += `<line class="axis" x1="${left}" x2="${W - right}" y1="${base}" y2="${base}"/><text class="tick" x="${left - 8}" y="${base + 4}" text-anchor="end">0</text>`;
    // 件数の分かっている点だけを結ぶ。
    let run = [];
    const flush = () => { if (run.length > 1) svg += `<polyline class="line" points="${run.join(" ")}"/>`; run = []; };
    const known = events.map((e) => value(e, k));
    const peak = Math.max(0, ...known.filter((v) => v !== null));
    let labelled = false;
    known.forEach((v, i) => {
      if (v === null) return flush();
      run.push(`${x(i)},${y(v)}`);
    });
    flush();
    known.forEach((v, i) => {
      if (v === null) return;
      svg += `<circle class="dot" cx="${x(i)}" cy="${y(v)}" r="${events.length > 24 ? 3 : 4}"/>`;
      if (v > 0 && v === peak && !labelled) { labelled = true; svg += `<text class="value" x="${x(i)}" y="${y(v) - 9}" text-anchor="middle">${v}</text>`; }
    });
  });
  const every = Math.ceil(events.length / 10);
  events.forEach((e, i) => {
    if (i % every === 0 || i === events.length - 1) svg += `<text class="tick" x="${x(i)}" y="${H - 8}" text-anchor="middle">${i + 1}</text>`;
    const parts = CHECK_KINDS.map((k) => `${k.label} ${value(e, k) === null ? "—" : `${value(e, k)} 件`}`);
    const tip = `${i + 1} 回目|${e.doc ? e.doc.name : "ドラフト"}|${parts.join("|")}`;
    svg += `<rect class="hit" x="${left + band * i}" y="${top}" width="${band}" height="${floor - top}" tabindex="0" data-tip="${esc(tip)}" aria-label="${esc(tip.replace(/\|/g, "、"))}"/>`;
  });
  const total = (e) => violations(e.counts);
  return `<section><h2>機械検査の違反件数<span class="of">検査 ${events.length} 回</span></h2><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="機械検査の違反件数。種類ごとの推移。検査 ${events.length} 回、合計 ${total(events[0])} 件から ${total(events[events.length - 1])} 件">${svg}</svg></section>`;
}

// 査読の採点。行は観点、列は査読に進んだ文書。合格の条件も、同じ表の列として持つ。
function reviewTable(reviewed, config) {
  if (!reviewed.length) return "";
  const head = reviewed.map((d) => `<th class="num">${esc(d.v || d.name)}</th>`).join("");
  const row = (label, cells, condition) => `<tr><th scope="row">${esc(label)}</th>${cells.join("")}<td class="num sub">${esc(condition)}</td></tr>`;
  const count = (d, severity) => d.review.findings.filter((f) => f.severity === severity).length;
  const rows = [
    ...CRITERIA.map((c) => row(c.label, reviewed.map((d) => `<td class="num${d.review.scores[c.id] < config.reviewMinEach ? " low" : ""}">${d.review.scores[c.id]}</td>`), `${config.reviewMinEach} 以上`)),
    row("平均", reviewed.map((d) => `<td class="num${d.review.average < config.reviewMinAverage ? " low" : ""}">${d.review.average.toFixed(2)}</td>`), `${config.reviewMinAverage.toFixed(1)} 以上`),
    row("修正必須の指摘", reviewed.map((d) => `<td class="num${d.review.must ? " low" : ""}">${d.review.must} 件</td>`), "0 件"),
    row("修正推奨の指摘", reviewed.map((d) => `<td class="num">${count(d, "should")} 件</td>`), ""),
  ];
  const verdict = `<tr class="total"><th scope="row">合否</th>${reviewed.map((d) => `<td class="num">${mark(d.review.pass ? "good" : "bad", d.review.pass ? "合格" : "不合格")}</td>`).join("")}<td></td></tr>`;
  return `<section><h2>査読の採点<span class="of">5点満点</span></h2><div class="scroll"><table><thead><tr><th>観点</th>${head}<th class="num">合格の条件</th></tr></thead><tbody>${rows.join("")}${verdict}</tbody></table></div></section>`;
}

// 機械検査の規則と、その結果。規則の名前と対象は、検査のときにハーネスが記録したもの(checks.json の rules)。
function rulesTable(d) {
  const rules = d && d.checks && d.checks.rules;
  if (!rules) return "";
  let last = null;
  const rows = rules.map((r) => {
    const kind = r.kind === last ? "" : kindLabel(r.kind);
    last = r.kind;
    const result = r.violations ? mark("bad", `違反 ${r.violations} 件`) : r.empty ? mark("none", "対象なし") : mark("good", "違反なし");
    return `<tr${kind ? ' class="first"' : ""}><td>${kind}</td><th scope="row">${esc(r.name)}</th><td>${esc(r.target)}</td><td>${result}</td></tr>`;
  });
  return `<section><h2>機械検査の規則と結果<span class="of">${esc(d.name)}</span></h2><div class="scroll"><table class="rules"><thead><tr><th>種類</th><th>規則</th><th>対象</th><th>結果</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></section>`;
}

function detail(d, dir, open) {
  const n = violations(d.mechanical.counts);
  const r = d.review;
  const parts = [`機械検査 ${n ? `違反 ${n} 件` : "違反なし"}`];
  if (r) parts.push(`査読 ${r.pass ? "合格" : "不合格"} ${r.average.toFixed(2)}`);
  for (const h of d.verdicts) parts.push(`依頼者 ${VERDICTS[h.verdict]}`);
  const shot = fs.existsSync(path.join(dir, d.folder, "desktop.jpg")) ? `<a class="shot" href="${d.folder}/desktop.jpg"><img src="${d.folder}/desktop.jpg" alt="${esc(d.name)}の画面(幅 1280px)" loading="lazy"></a>` : "<div></div>";
  const mech = d.mechanical.findings.length
    ? `<h3>機械検査の違反</h3><ul>${d.mechanical.findings.filter((f) => f.severity === "error").map((f) => `<li><span class="chip">${kindLabel(f.category)}</span>${esc(f.where)}: ${esc(f.message)}${f.excerpt ? `<span class="quote">${esc(f.excerpt)}</span>` : ""}</li>`).join("")}</ul>`
    : "";
  const rev = r
    ? `${r.summary ? `<h3>査読エージェントの講評</h3><p>${esc(r.summary)}</p>` : ""}${r.findings.length ? `<h3>査読エージェントの指摘</h3><ul>${r.findings.map((f) => `<li><span class="chip">${SEVERITY[f.severity] || esc(f.severity)}</span>${esc(f.where)}: ${esc(f.problem)}<span class="quote">直し方: ${esc(f.fix)}</span></li>`).join("")}</ul>` : ""}${(r.confirmations || []).length ? `<h3>依頼者への確認事項</h3><ul>${r.confirmations.map((c) => `<li>${esc(c.where)}: ${esc(c.concern)}<span class="quote">従った依頼者の言葉: ${esc(c.instruction)}</span></li>`).join("")}</ul>` : ""}`
    : "";
  const ver = d.verdicts.map((h) => `<h3>依頼者の判定</h3><p>${VERDICTS[h.verdict]}${comment(h) ? `<span class="quote">${esc(comment(h))}</span>` : ""}</p>`).join("");
  return `<details${open ? " open" : ""}><summary><span class="ver">${esc(d.v || d.name)}</span><span class="sub">${esc(parts.join("、"))}</span></summary><div class="body">${shot}<div><p><a href="${d.folder}/report.html" target="_blank" rel="noopener">${esc(d.folder)}/report.html</a></p>${mech}${rev}${ver}</div></div></details>`;
}

function statusLabel(state, rejected) {
  return {
    active: rejected ? "却下を受けて修正中" : "作成中",
    awaiting_approval: "依頼者の承認待ち",
    escalated: "自動修正の上限に到達、依頼者の判断待ち",
    approved: "承認済み",
    abandoned: "打ち切り",
  }[state.status] || state.status;
}

export function renderRecord(id) {
  const config = loadConfig();
  const { state, log, dir, docs, openDrafts } = collect(id);
  const premise = log.filter((e) => e.type === "premise").pop();
  const stalled = log.filter((e) => e.type === "stalled").length;
  const versions = docs.filter((d) => d.v);
  const handed = versions.filter((d) => d.reached === "requester");
  const reviewed = docs.filter((d) => d.review);
  const stoppedAt = (where) => versions.filter((d) => d.reached === where).length;
  // 機械検査の累計は、検査の回数と、そのうち違反が見つかった回数。ドラフトの検査も検証時の検査も、同じ1回として数える(グラフの点と同じ)。
  const checks = log.filter((e) => e.type === "draft" || e.type === "mechanical").map((e) => violations(e.type === "draft" ? draftCounts(e) : e.counts));
  const verdicts = log.filter((e) => e.type === "verdict");
  const lastVerdict = verdicts[verdicts.length - 1];
  const rejects = verdicts.filter((h) => h.verdict === "reject").length;
  const latest = [...docs].reverse().find((d) => d.folder);

  const facts = [
    ["実行", esc(id)],
    ["開始", esc(dateTime(state.createdAt))],
    ["状態", esc(statusLabel(state, rejects > 0))],
    ["査読", `${REVIEW_MODES[state.reviewMode]}${state.reviewMode === "gate" ? `(自動修正 ${state.maxReviewFix} 回まで)` : ""}`],
    ["依頼", fs.existsSync(path.join(dir, "request.md")) ? '<a href="request.md">request.md</a>' : dash],
    ["前提", `<a href="premise.md">premise.md</a>、${premise ? `依頼者が確認 ${esc(time(premise.ts))}` : "依頼者は未確認"}`],
    ...(stalled ? [["ゲートの解除", `${stalled} 回`]] : []),
    ["ログ", '<a href="log.jsonl">log.jsonl</a>'],
  ];
  // 冒頭の数字は、最後に引き渡したバージョンの断面。大きい字がそのバージョンの結果、小さい字がそこまでの累計。
  const last = handed[handed.length - 1];
  const lastViolations = last ? violations(last.mechanical.counts) : 0;
  // 引き渡したバージョンについて、査読エージェントが依頼者に確かめてほしいと挙げたこと。判定の前に目に入るよう、冒頭の数字のすぐ下に出す。
  const asks = (last && last.review && last.review.confirmations) || [];
  const asksBlock = asks.length
    ? `<section class="asks"><h2>依頼者への確認事項<span class="of">査読エージェントから、バージョン ${esc(last.v)}、${asks.length} 件</span></h2><ul>${asks.map((c) => `<li><strong>${esc(c.where)}</strong>: ${esc(c.concern)}<span class="quote">従った依頼者の言葉: ${esc(c.instruction)}</span></li>`).join("")}</ul></section>`
    : "";
  const tiles = [
    { label: "引き渡したバージョン", value: last ? last.v : "—", sub: `全 ${versions.length} バージョン` },
    { label: "機械検査", value: last ? (lastViolations ? `違反 ${lastViolations} 件` : "違反なし") : "—", sub: `検査 ${checks.length} 回、違反あり ${checks.filter((n) => n > 0).length} 回` },
    {
      label: "査読",
      value: state.reviewMode === "off" ? "なし" : last && last.review ? (last.review.pass ? "合格" : "不合格") : "—",
      sub: [last && last.review ? `平均 ${last.review.average.toFixed(2)}` : "", state.reviewMode === "gate" ? `自動修正 ${stoppedAt("review")} 回` : ""].filter(Boolean).join("、"),
    },
    { label: "依頼者の判定", value: lastVerdict ? VERDICTS[lastVerdict.verdict] : "—", sub: rejects ? `却下 ${rejects} 回` : "" },
  ];
  const pair = [violationsChart(log, docs), reviewTable(reviewed, config)].filter(Boolean);
  const details = docs.filter((d) => d.folder);

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>作成記録 ${esc(id)}</title>
<style>
:root{color-scheme:light;--surface:#fff;--ink:#1a1a1a;--ink2:#6a6a6a;--rule:#e4e4e4;--axis:#c2c2c2;--s1:#257de0;--good:#0aac23;--bad:#dc3c3d}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--rule:#303030;--axis:#474747;--s1:#338ced}}
*{box-sizing:border-box}
body{margin:0;background:var(--surface);color:var(--ink);font:15px/1.65 system-ui,-apple-system,"Segoe UI","Yu Gothic UI",sans-serif}
main{max-width:1040px;margin:0 auto;padding:44px 24px 80px}
a{color:inherit;text-underline-offset:3px}
.eyebrow{font-size:13px;font-weight:500;color:var(--ink2);letter-spacing:.04em}
h1{font-size:21px;font-weight:600;line-height:1.5;margin:6px 0 0;max-width:36em}
.open{display:inline-flex;align-items:center;gap:8px;margin:18px 0 4px;padding:10px 22px;border-radius:6px;background:var(--ink);color:var(--surface);font-size:15px;font-weight:600;text-decoration:none}
.open:hover{opacity:.85}.open:focus-visible{outline:2px solid var(--s1);outline-offset:2px}
.facts{display:flex;flex-wrap:wrap;gap:4px 28px;margin:18px 0 0;font-size:13px}
.facts div{display:flex;gap:8px}.facts dt{color:var(--ink2)}.facts dd{margin:0}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);margin:28px 0 0;border-top:1px solid var(--ink);border-bottom:1px solid var(--rule)}
.tile{padding:16px 20px 16px 0;min-width:0}.tile+.tile{padding-left:20px;border-left:1px solid var(--rule)}
.tile .label{font-size:13px;color:var(--ink2)}.tile .value{font-size:30px;font-weight:600;line-height:1.35;font-variant-numeric:tabular-nums}.tile .sub{margin:0;display:block;min-height:1.65em}
@media (max-width:640px){.tiles{grid-template-columns:repeat(2,1fr)}.tile:nth-child(3){padding-left:0;border-left:0}.tile:nth-child(n+3){border-top:1px solid var(--rule)}}
section{margin-top:48px;min-width:0}
h2{font-size:16px;font-weight:600;margin:0 0 10px}
h3{font-size:13px;font-weight:600;color:var(--ink2);margin:18px 0 4px}
.of,.unit{font-weight:400;color:var(--ink2);font-size:13px;margin-left:10px}
.unit{font-size:12px;margin-left:8px}
.sub{color:var(--ink2);font-size:13px;margin-left:8px}
td.sub{margin:0}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(430px,100%),1fr));gap:0 56px}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{padding:9px 20px 9px 0;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top;white-space:nowrap;font-weight:400}
th:last-child,td:last-child{padding-right:0}
thead th{font-size:12px;color:var(--ink2);border-bottom-color:var(--ink);vertical-align:bottom}
.num{text-align:right;font-variant-numeric:tabular-nums}
td.low{font-weight:700}
tr.total th,tr.total td{border-bottom:0}
.ver{font-variant-numeric:tabular-nums;font-weight:600;letter-spacing:.02em}
.ledger td.wrap{white-space:normal;min-width:18em}
.said{display:block;margin-top:4px;max-width:30em;color:var(--ink2);font-size:13px;line-height:1.6}
.rules th[scope=row]{white-space:normal}.rules td:first-child{color:var(--ink2)}
.mark{display:inline-flex;align-items:center;gap:6px}
.mark i{display:inline-grid;place-items:center;width:16px;height:16px;border-radius:50%;color:#fff;font-size:10px;font-style:normal;font-weight:700;flex:none}
.mark.good i{background:var(--good)}.mark.bad i{background:var(--bad)}.mark.none i{background:var(--axis)}.mark.none{color:var(--ink2)}
.chip{display:inline-block;border:1px solid var(--axis);border-radius:3px;padding:0 6px;margin-left:10px;font-size:12px;line-height:1.6;color:var(--ink2);white-space:nowrap}
svg{display:block;width:100%;height:auto;overflow:visible}
.grid{stroke:var(--rule);stroke-width:1}.axis{stroke:var(--axis);stroke-width:1}
.tick{fill:var(--ink2);font-size:12px;font-variant-numeric:tabular-nums}.panel{fill:var(--ink);font-size:12px;font-weight:600}.value{fill:var(--ink);font-size:13px;font-weight:600}
.line{fill:none;stroke:var(--s1);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.dot{fill:var(--s1);stroke:var(--surface);stroke-width:2}
.ref{stroke:var(--axis);stroke-width:1;stroke-dasharray:3 3}
.hit{fill:transparent;outline:none;cursor:default}.hit:focus-visible{stroke:var(--ink2);stroke-width:1}
details{border-bottom:1px solid var(--rule)}details:first-of-type{border-top:1px solid var(--ink)}
summary{cursor:pointer;padding:10px 0}
.body{display:grid;grid-template-columns:minmax(0,240px) minmax(0,1fr);gap:28px;padding:6px 0 22px}
@media (max-width:640px){.body{grid-template-columns:1fr}}
.body p{margin:0}.body ul{margin:0;padding-left:1.2em}.body li{margin:6px 0}
.body h3:first-child{margin-top:0}
.quote{display:block;color:var(--ink2)}
.asks{margin-top:28px;padding:16px 22px 18px;border:1px solid var(--s1);border-left-width:6px;border-radius:4px;background:color-mix(in srgb,var(--s1) 8%,var(--surface))}
.asks h2{margin:0 0 8px}.asks ul{margin:0;padding-left:1.2em}.asks li+li{margin-top:8px}
.chip.ask{border-color:var(--s1);color:var(--ink);font-weight:600}
.ledger .chip{display:block;width:max-content;margin:5px 0 0 22px}
.shot img{width:100%;max-height:300px;object-fit:cover;object-position:top;border:1px solid var(--rule);display:block}
#tip{position:fixed;pointer-events:none;background:var(--ink);color:var(--surface);font-size:12px;line-height:1.5;padding:7px 10px;border-radius:4px;display:none;z-index:9;max-width:260px}
</style>
</head>
<body>
<main>
<div class="eyebrow">作成記録</div>
<h1>${esc(premiseTitle(id) || id)}</h1>
${last && last.folder ? `<a class="open" href="${last.folder}/report.html" target="_blank" rel="noopener">文書を開く<span aria-hidden="true">↗</span></a>` : ""}
<dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>
<div class="tiles">${tiles.map((t) => `<div class="tile"><div class="label">${esc(t.label)}</div><div class="value">${esc(t.value)}</div><span class="sub">${esc(t.sub)}</span></div>`).join("")}</div>
${asksBlock}
${docs.length || openDrafts.length ? `<section><h2>バージョンの履歴</h2>${ledger(docs, openDrafts)}</section>` : ""}
${pair.length ? `<div class="pair">${pair.join("")}</div>` : ""}
${rulesTable(latest)}
${details.length ? `<section><h2>バージョンごとの詳細</h2>${details.map((d) => detail(d, dir, d === latest)).join("")}</section>` : ""}
</main>
<div id="tip" role="status"></div>
<script>
(function(){var tip=document.getElementById("tip");
function show(el,x,y){tip.innerHTML=el.getAttribute("data-tip").split("|").map(function(s,i){return i?s:"<b>"+s+"</b>"}).join("<br>");tip.style.display="block";
var w=tip.offsetWidth,h=tip.offsetHeight;tip.style.left=Math.max(8,Math.min(x+14,innerWidth-w-8))+"px";tip.style.top=Math.max(8,y-h-12)+"px"}
document.querySelectorAll("[data-tip]").forEach(function(el){
el.addEventListener("mousemove",function(e){show(el,e.clientX,e.clientY)});
el.addEventListener("mouseleave",function(){tip.style.display="none"});
el.addEventListener("focus",function(){var r=el.getBoundingClientRect();show(el,r.left+r.width/2,r.top+20)});
el.addEventListener("blur",function(){tip.style.display="none"})})})();
</script>
</body>
</html>
`;
}

export function writeRecord(id) {
  const file = path.join(runDir(id), "record.html");
  fs.writeFileSync(file, renderRecord(id));
  return file;
}
