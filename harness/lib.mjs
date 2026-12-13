// 実行の状態とログを読み書きする共通部品。
// 状態は docloop-runs/<id>/state.json、履歴は docloop-runs/<id>/log.jsonl に置く(使っているプロジェクトの下)。どちらもハーネスだけが書く。
// 用語は docs/glossary.md に合わせる(依頼者、作成エージェント、査読エージェント、機械検査、査読、バージョンなど)。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { scaffold } from "./theme.mjs";

// 道具の置き場所(プラグインの直下)。ハーネス、テーマ、設定がある。読むだけで、書かない。
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 作業の置き場所。プラグインを使っているプロジェクト。実行の記録と文書は、この下に書く。
export function workRoot() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

// ハーネスのコマンドの書き方。どのフォルダからでも同じに動くよう、置き場所を含めて書く。
export const CLI = `node "${ROOT.replace(/\\/g, "/")}/harness/cli.mjs"`;

const DEFAULTS = {
  maxReviewFix: 2, // 査読の不合格による自動修正の上限。依頼者が選ぶ
  maxMechanicalFix: 5, // 機械検査の違反による自動修正の安全弁。違反はなくなるまで直させるが、無限には回さない
  review: "gate",
  textlintMaxErrors: 0,
  reviewMinEach: 3,
  reviewMinAverage: 4.0,
  minTextLength: 800,
  confirmPremise: true,
  browserChannels: ["msedge", "chrome"],
};

// 査読の観点。査読エージェントは各観点を 1〜5 点で採点する。
export const CRITERIA = [
  { id: "fit", label: "前提への適合" },
  { id: "evidence", label: "根拠の妥当性" },
  { id: "logic", label: "論理構成" },
  { id: "usefulness", label: "具体性と有用性" },
  { id: "audience", label: "読者への適合" },
  { id: "visual", label: "視覚的品質と可読性" },
];

// 機械検査の種類。機械検査は決定論的で、AI の判断である査読とは別物として扱う。
export const CHECK_KINDS = [
  { id: "textlint", label: "文章" },
  { id: "render", label: "表示" },
  { id: "theme", label: "テーマ" },
  { id: "consistency", label: "整合" },
];

// 査読の使い方。gate = 不合格なら自動修正する、advisory = 結果を依頼者に見せるだけ、off = 査読しない。
export const REVIEW_MODES = { gate: "自律", advisory: "示唆", off: "なし" };

export function normalizeMode(value) {
  if (value in REVIEW_MODES) return value;
  throw new Error(`査読(--review)の指定は gate、advisory、off のいずれか(指定: ${value})`);
}

export function runsRoot() {
  return process.env.DOCLOOP_RUNS || path.join(workRoot(), "docloop-runs");
}

export function loadConfig() {
  const file = process.env.DOCLOOP_CONFIG || path.join(ROOT, "docloop.config.json");
  if (!fs.existsSync(file)) return { ...DEFAULTS };
  return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file, "utf8")) };
}

export function runDir(id) {
  return path.join(runsRoot(), id);
}

export function currentRunId() {
  const file = path.join(runsRoot(), ".current");
  if (!fs.existsSync(file)) return null;
  const id = fs.readFileSync(file, "utf8").trim();
  return id && fs.existsSync(path.join(runDir(id), "state.json")) ? id : null;
}

export function setCurrentRun(id) {
  fs.mkdirSync(runsRoot(), { recursive: true });
  fs.writeFileSync(path.join(runsRoot(), ".current"), id + "\n");
}

export function readState(id) {
  const state = JSON.parse(fs.readFileSync(path.join(runDir(id), "state.json"), "utf8"));
  // 上限を機械検査と査読に分ける前の記録を読めるようにする。
  if (state.maxReviewFix === undefined && state.maxAutoFix !== undefined) state.maxReviewFix = state.maxAutoFix;
  if (typeof state.fixes === "number") state.fixes = { mechanical: 0, review: state.fixes };
  return state;
}

export function writeState(state) {
  fs.writeFileSync(path.join(runDir(state.id), "state.json"), JSON.stringify(state, null, 2) + "\n");
}

export function appendLog(id, entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  fs.appendFileSync(path.join(runDir(id), "log.jsonl"), line + "\n");
}

export function readLog(id) {
  const file = path.join(runDir(id), "log.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

export function listRuns() {
  if (!fs.existsSync(runsRoot())) return [];
  return fs
    .readdirSync(runsRoot(), { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(runsRoot(), d.name, "state.json")))
    .map((d) => d.name)
    .sort();
}

export function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);
}

// 依頼者の判定の尋ね方。質問はこの言い回しを含み、選択肢の名前はこのとおりにする。hook が回答から読み取る。
export const VERDICT_QUESTION = /承認しますか/;
export const VERDICT_LABELS = { 承認: "approve", 却下: "reject", 中止: "abandon" };

// ハーネスが置いた雛形のままか。title だけを埋めた状態も、まだ本文がないので雛形のままとして扱う。
export function stillScaffold(state, file) {
  if (!state.scaffoldHash || !fs.existsSync(file)) return false;
  const html = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").replace(/<title>[^<]*<\/title>/, "<title></title>");
  return crypto.createHash("sha256").update(html).digest("hex").slice(0, 16) === state.scaffoldHash;
}

// バージョンは、機械検査を通って査読か依頼者に進んだ文書の控え。番号は2桁で、その文書がどこで止まったかを表す。
//   1桁目: 依頼者に引き渡された
//   2桁目: 査読で不合格になり、自動修正に回った
// 1桁目が上がると、2桁目は 0 に戻る。例: 0.1 → 0.2 → 1.0 → 1.1 → 2.0
// 機械検査に違反がある文書は、バージョンにならない。
export const LEVELS = { requester: 0, review: 1 };

export function nextVersion(num, reached) {
  const level = LEVELS[reached];
  return num.map((n, i) => (i < level ? n : i === level ? n + 1 : 0));
}

// 番号は結果が出てから決まる。それまでの控えは、この名前のフォルダに置く。
export const PENDING = "_pending";

// バージョンの控え(文書、機械検査の結果、画面の画像、査読の結果)を置くフォルダ。
export function versionDir(id, name) {
  return path.join(runDir(id), "versions", name);
}

// 前提(premise.md)の1行目の見出し。何についての文書かを表す題で、作成記録の題にも使う。
export function premiseTitle(id) {
  const file = path.join(runDir(id), "premise.md");
  if (!fs.existsSync(file)) return null;
  const m = /^#\s+(.+)$/m.exec(fs.readFileSync(file, "utf8"));
  return m ? m[1].trim() : null;
}

// 依頼者の発言の控え。依頼の原文を、作成エージェントを介さずに記録するために、セッションごとに直近の発言を置く。
// 実行を始めていないプロジェクトにフォルダを作らないよう、一時フォルダに置く。
export function promptsDir() {
  return path.join(process.env.DOCLOOP_RUNS || path.join(os.tmpdir(), "docloop"), ".prompts");
}

export function promptFile(sessionId) {
  return path.join(promptsDir(), String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_") + ".json");
}

// 前提(premise.md)の内容を表す値。依頼者が確認した後に変わっていないかを見るのに使う。
export function premiseHash(id) {
  const file = path.join(runDir(id), "premise.md");
  return fs.existsSync(file) ? sha(file) : null;
}

export function createRun({ slug, review, maxReviewFix } = {}) {
  const config = loadConfig();
  const reviewMode = normalizeMode(review ?? config.review);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safe = (slug || "report").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "report";
  let id = `${stamp}-${safe}`;
  for (let n = 2; fs.existsSync(runDir(id)); n++) id = `${stamp}-${safe}-${n}`;
  fs.mkdirSync(path.join(runDir(id), "versions"), { recursive: true });
  fs.writeFileSync(path.join(runDir(id), "report.html"), scaffold());
  const state = {
    id,
    createdAt: now.toISOString(),
    status: "active", // active | awaiting_approval | escalated | approved | abandoned
    reviewMode,
    maxReviewFix: maxReviewFix ?? config.maxReviewFix,
    num: [0, 0], // 最後に番号が決まったバージョン
    v: null, // 最後に検証にかけた文書の控えの名前。番号が決まるまでは PENDING
    seq: 0, // 検証にかけた回数(内部の通し番号)
    pending: false, // 最後の控えの番号が、まだ決まっていない(査読の結果待ち)
    stopped: null, // 最後のバージョンが止まった場所("mechanical" か "review")。自動修正の対象
    fixes: { mechanical: 0, review: 0 },
    limit: null, // 最後の引き渡しの後に、自動修正に回した回数
    scaffoldHash: sha(path.join(runDir(id), "report.html")), // ハーネスが置いた雛形の内容。本文を書くまでは、ドラフトとして扱わない
    lastHash: null, // 最後に検証にかけた文書の内容
    mechanical: null, // 最後の控えの、機械検査の結果
    review: null, // 最後の控えの、査読の結果
    requireChange: false, // 依頼者の却下に、まだ対応していない
    handoffNotified: false,
    draft: null,
    premise: null,
    sessionId: null,
    stall: null,
  };
  writeState(state);
  appendLog(id, { type: "start", reviewMode, maxReviewFix: state.maxReviewFix });
  setCurrentRun(id);
  return state;
}
