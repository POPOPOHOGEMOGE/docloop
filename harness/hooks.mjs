// Claude Code の hook から呼ばれる入口(hooks/hooks.json)。`node harness/hooks.mjs <prompt|guard|post|stop|subagent-stop>`。
// 入力は stdin の JSON、出力は stdout の JSON。進行中の実行がこのセッションのものでなければ何もしない。
import path from "node:path";
import fs from "node:fs";
import { restoreTheme, themeIntact } from "./theme.mjs";
import { CHECK_KINDS, PENDING, REVIEW_MODES, ROOT, VERDICT_LABELS, VERDICT_QUESTION, appendLog, currentRunId, promptFile, promptsDir, readLog, readState, runDir, sha, stillScaffold, versionDir, workRoot, writeState } from "./lib.mjs";

// 査読エージェント。プラグインのサブエージェントは「プラグイン名:名前」で呼ばれる。
const REVIEWER = "doc-reviewer";
const isReviewer = (name) => name === REVIEWER || String(name || "").endsWith(":" + REVIEWER);

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data.trim() ? JSON.parse(data) : {};
}

const norm = (p) => path.resolve(p).replace(/\\/g, "/").toLowerCase();
const inside = (file, dir) => norm(file) === norm(dir) || norm(file).startsWith(norm(dir) + "/");
const out = (obj) => process.stdout.write(JSON.stringify(obj));
const deny = (reason) => out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
const cliCommand = (command, names) => new RegExp(`cli\\.mjs["']?\\s+(${names})\\b`).test(command || "");

// ハーネスのコマンド1つだけからなる呼び出しなら、その引数を返す。ほかのコマンドとつないだものや、引用符・記号を含むものは対象にしない。
function harnessCall(command, cwd) {
  const m = /^\s*node\s+(?:"([^"]+)"|'([^']+)'|(\S+))((?:\s+[A-Za-z0-9_.:=\/-]+)*)\s*$/.exec(command || "");
  if (!m) return null;
  const script = (m[1] || m[2] || m[3]).replace(/^\/([A-Za-z])\//, "$1:/"); // Git Bash の /d/... も受ける
  if (norm(path.resolve(cwd || workRoot(), script)) !== norm(path.join(ROOT, "harness", "cli.mjs"))) return null;
  return m[4].trim().split(/\s+/).filter(Boolean);
}
// 依頼者の決定を記録しないコマンド。許可の確認を省く。
const FREE = ["start", "verify", "status", "open", "record", "theme", "resume"];

function activeRun(input) {
  const id = currentRunId();
  if (!id) return null;
  const state = readState(id);
  const closed = state.status === "approved" || state.status === "abandoned";
  return { id, state, mine: state.sessionId === input.session_id && !closed };
}

// PreToolUse: ハーネスの記録と規則を、作成エージェントが書き換えられないようにする。依頼者の確認と判定は、必ず依頼者に確かめさせる。
function guard(input) {
  const file = input.tool_input && input.tool_input.file_path;
  if (file && inside(file, promptsDir())) return deny("依頼者の発言の控えは、ハーネスだけが書きます。");
  const tool = input.tool_name;
  const shell = tool === "Bash" || tool === "PowerShell";
  if (shell && !input.agent_type) {
    const args = harnessCall(input.tool_input && input.tool_input.command, input.cwd);
    if (args && FREE.includes(args[0])) {
      return out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "docloop のハーネスのコマンドです。" } });
    }
  }
  const run = activeRun(input);
  if (!run) return;
  if (shell) {
    if (cliCommand(input.tool_input && input.tool_input.command, "verdict|pause|confirm-premise|configure")) {
      out({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: "依頼者の確認や判定を記録する操作です。内容を確認して許可してください。",
        },
      });
    }
    return;
  }
  const target = input.tool_input && input.tool_input.file_path;
  if (!target) return;
  const dir = runDir(run.id);

  if (isReviewer(input.agent_type)) {
    const allowed = path.join(versionDir(run.id, PENDING), "review.json");
    if (norm(target) !== norm(allowed)) deny(`査読エージェントが書けるのは ${path.relative(workRoot(), allowed).replace(/\\/g, "/")} だけです。`);
    return;
  }
  if (!run.mine) return;

  const protectedInRun = ["state.json", "log.jsonl", "record.html", "request.md", "rejections.md"].some((f) => norm(target) === norm(path.join(dir, f)));
  if (protectedInRun || inside(target, path.join(dir, "versions")) || inside(target, path.join(dir, ".drafts")) || norm(target) === norm(path.join(dir, "..", ".current"))) {
    return deny("実行の記録(状態、ログ、バージョンの控え、査読の結果)はハーネスだけが書きます。report.html を直して、検証にかけてください。");
  }
  const rules = ["harness", "theme", "skills", "agents", "hooks", ".claude-plugin", "docloop.config.json", ".textlintrc.json"].map((f) => path.join(ROOT, f));
  if (rules.some((r) => inside(target, r))) {
    return deny("実行中は検査の規則(ハーネス、テーマ、Skill、査読エージェントの指示、設定ファイル)を変更できません。規則ではなく文書を直してください。");
  }
}

// AskUserQuestion の結果から、依頼者が選んだ答えの文字列を取り出す。結果の形が違っても拾えるようにする。
function requesterAnswers(input) {
  const found = [];
  const take = (v) => {
    if (typeof v === "string") found.push(v);
    else if (Array.isArray(v)) v.forEach(take);
    else if (v && typeof v === "object") Object.values(v).forEach(take);
  };
  for (const source of [input.tool_response, input.tool_input]) {
    if (source && typeof source === "object" && source.answers) take(source.answers);
  }
  if (!found.length && typeof input.tool_response === "string") {
    for (const m of input.tool_response.matchAll(/=\s*"([^"]+)"/g)) found.push(m[1]);
  }
  return found;
}

// AskUserQuestion の結果から、質問と答えの組を取り出す。
function answerPairs(input) {
  for (const source of [input.tool_response, input.tool_input]) {
    if (source && typeof source === "object" && source.answers && typeof source.answers === "object") {
      return Object.entries(source.answers).map(([q, a]) => [q, Array.isArray(a) ? a.join("、") : String(a)]);
    }
  }
  if (typeof input.tool_response === "string") return [...input.tool_response.matchAll(/"([^"]+)"\s*=\s*"([^"]*)"/g)].map((m) => [m[1], m[2]]);
  return [];
}

const handedOver = (state) => state.status === "awaiting_approval" || state.status === "escalated";
const say = (event, text) => out({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
const rejectedNote = (v, comment) =>
  `ハーネスが依頼者の判定を記録しました(バージョン ${v} を却下)。依頼者のコメント: 「${comment}」。コメントに沿ってドラフトを直し、検証にかけてください。前提が変わる指示なら、premise.md を直して確認を取り直してください。verdict コマンドは実行しないでください。`;

// 引き渡したバージョンへの依頼者の判定を、選択肢への回答から直接記録する。コメントは、依頼者が書いた文字のまま。
async function applyVerdict(id, input) {
  const state = readState(id);
  const hit = answerPairs(input).find(([q]) => VERDICT_QUESTION.test(q));
  if (!hit) return;
  const answer = hit[1].trim();
  const label = Object.keys(VERDICT_LABELS).find((l) => answer.startsWith(l));
  // 選択肢を選ばずに書かれた文字は、却下のコメントとして扱う。
  const verdict = label ? VERDICT_LABELS[label] : "reject";
  const comment = label ? answer.slice(label.length).replace(/^[\s:：、。,.\-—]+/, "").trim() : answer;
  if (verdict === "reject" && !comment) {
    state.rejectPending = true;
    writeState(state);
    return say("PostToolUse", `依頼者はバージョン ${state.v} の却下を選びました。直したい点はまだ書かれていません。直したい点を依頼者に尋ねて、そこで止まってください。依頼者の次の発言を、ハーネスが却下のコメントとしてそのまま記録します。verdict コマンドは実行しないでください。`);
  }
  const { recordVerdict } = await import("./gate.mjs");
  recordVerdict(id, verdict, comment, "dialog");
  if (verdict === "reject") return say("PostToolUse", rejectedNote(state.v, comment));
  say("PostToolUse", `ハーネスが依頼者の判定を記録しました(バージョン ${state.v} を${verdict === "approve" ? "承認。これが最終版です" : "採用せず、実行を中止"})。verdict コマンドは実行しないでください。`);
}

// 依頼者が選択肢で答えた内容を、作成エージェントを介さずに実行へ反映する。
async function applyAnswers(id, input) {
  const state = readState(id);
  if (state.sessionId !== input.session_id) return;
  if (handedOver(state)) return applyVerdict(id, input);
  const answers = requesterAnswers(input);
  if (!answers.length) return;
  const notes = [];
  if (!state.seq) {
    const mode = answers.some((a) => a.startsWith("自律")) ? "gate" : answers.some((a) => a.startsWith("示唆")) ? "advisory" : answers.some((a) => a.startsWith("なし")) ? "off" : null;
    const limit = mode === "gate" ? answers.map((a) => /^自律\D*([0-9]+)\s*回/.exec(a)).find(Boolean) : null;
    if (mode) {
      state.reviewMode = mode;
      notes.push(`査読: ${REVIEW_MODES[mode]}`);
    }
    if (limit) {
      state.maxReviewFix = parseInt(limit[1], 10);
      notes.push(`査読の不合格による自動修正の上限: ${state.maxReviewFix} 回`);
    }
    if (notes.length) {
      writeState(state);
      appendLog(id, { type: "configured", reviewMode: state.reviewMode, maxReviewFix: state.maxReviewFix, via: "dialog" });
    }
  }
  if (answers.some((a) => a.startsWith("この前提で進める")) && !answers.some((a) => a.startsWith("前提を直す"))) {
    const { confirmPremise } = await import("./gate.mjs");
    confirmPremise(id, "dialog");
    notes.push("前提: 依頼者が確認済み");
  }
  if (notes.length) out({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `ハーネスが依頼者の回答を記録しました(${notes.join("、")})。` } });
}

// UserPromptSubmit: 依頼者の発言を、そのまま控える。ふだんは何も出力しない(出力すると、作成エージェントの文脈に入る)。
// 依頼者が却下を選んで、直したい点をまだ伝えていないときは、この発言を却下のコメントとして記録する。
async function prompt(input) {
  if (input.agent_type || typeof input.prompt !== "string" || !input.prompt.trim() || !input.session_id) return;
  const file = promptFile(input.session_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ts: new Date().toISOString(), text: input.prompt }));
  // 1日より古い控えは消す。
  for (const f of fs.readdirSync(path.dirname(file))) {
    const old = path.join(path.dirname(file), f);
    if (Date.now() - fs.statSync(old).mtimeMs > 24 * 3600 * 1000) fs.rmSync(old, { force: true });
  }
  const id = currentRunId();
  if (!id) return;
  const state = readState(id);
  const text = input.prompt.trim();
  if (state.sessionId !== input.session_id || !state.rejectPending || !handedOver(state) || text.startsWith("/")) return;
  const { recordVerdict } = await import("./gate.mjs");
  recordVerdict(id, "reject", text, "prompt");
  say("UserPromptSubmit", rejectedNote(state.v, text));
}

// 実行を開始した直前の依頼者の発言を、依頼の原文として request.md に記録する。
// 発言の控えがないとき(hook が呼ばれない環境)は、request.md を作らず、原文がないことを記録に残す。
function recordRequest(id, sessionId) {
  if (readLog(id).some((e) => e.type === "request")) return;
  const file = promptFile(sessionId);
  let text = "";
  if (fs.existsSync(file)) {
    text = String(JSON.parse(fs.readFileSync(file, "utf8")).text || "").replace(/^\s*\/\S*html-report\b[ \t]*/, "").trim();
    fs.rmSync(file, { force: true });
  }
  if (text) fs.writeFileSync(path.join(runDir(id), "request.md"), text + "\n");
  appendLog(id, { type: "request", via: text ? "prompt" : "none" });
}

// PostToolUse: このセッションを実行に結び付ける。ドラフト(report.html)を書き換えたら、テーマの style 要素を確かめ(なければ入れ直す)、機械検査の結果をその場で返す。
async function post(input) {
  if (input.agent_type) return;
  const id = currentRunId();
  if (!id) return;
  const tool = input.tool_name;
  if (tool === "AskUserQuestion") return applyAnswers(id, input);
  if (tool === "Agent" || tool === "Task") {
    // 査読エージェントを起動したことを控える。完了の通知を待つ間は、Stop hook が終了を止めない。
    const state = readState(id);
    const gaveUp = state.reviewRetry && state.reviewRetry.v === state.seq && state.reviewRetry.count > 3;
    if (input.tool_input && isReviewer(input.tool_input.subagent_type) && state.sessionId === input.session_id && state.pending && !gaveUp) {
      state.reviewLaunched = state.seq;
      writeState(state);
    }
    return;
  }
  const bind = () => {
    const state = readState(id);
    if (state.sessionId !== input.session_id) {
      state.sessionId = input.session_id;
      writeState(state);
    }
  };
  const report = path.join(runDir(id), "report.html");
  if (tool === "Bash" || tool === "PowerShell") {
    if (cliCommand(input.tool_input && input.tool_input.command, "start")) {
      bind();
      return recordRequest(id, input.session_id);
    }
    if (cliCommand(input.tool_input && input.tool_input.command, "resume|verify")) return bind();
    if (readState(id).sessionId !== input.session_id) return;
  } else {
    const target = input.tool_input && input.tool_input.file_path;
    if (!target || norm(target) !== norm(report)) return;
    bind();
  }
  if (!fs.existsSync(report)) return;
  // テーマの style 要素が消えたり変わったりしていたら、ハーネスが入れ直す。書き込みは拒否しない(全体を書いた作業を無駄にしないため)。
  const notes = [];
  const emit = () => notes.length && out({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notes.join("\n\n") } });
  const html = fs.readFileSync(report, "utf8");
  if (!themeIntact(html)) {
    fs.writeFileSync(report, restoreTheme(html));
    notes.push("report.html のテーマの style 要素(data-docloop-theme)がないか、内容が変わっていたので、ハーネスが theme/theme.css の内容を入れ直しました。ファイルが変わったので、続ける前に読み直してください。見た目は、この style 要素にある変数と部品で決めます。");
  }
  // ドラフトを機械検査にかけ、種類ごとの違反件数を記録する。検証時と同じ規則で、画面の画像だけ撮らない。
  // 同じ内容は二度数えない。検証にかけた内容と、本文のない雛形は数えない。
  const hash = sha(report);
  const before = readState(id);
  if (hash === before.lastHash || stillScaffold(before, report) || (before.draft && before.draft.hash === hash)) return emit();
  try {
    fs.mkdirSync(path.join(runDir(id), ".drafts"), { recursive: true });
    fs.mkdirSync(path.join(runDir(id), ".drafts", hash));
  } catch {
    return emit(); // 同じ内容を別の hook がすでに記録した
  }
  const { runMechanical } = await import("./checks.mjs");
  const result = await runMechanical(report);
  const state = readState(id);
  state.draft = { hash, counts: result.counts };
  writeState(state);
  appendLog(id, { type: "draft", counts: result.counts });
  const total = CHECK_KINDS.reduce((a, k) => a + result.counts[k.id], 0);
  if (total) {
    const { formatViolations } = await import("./gate.mjs");
    const byKind = CHECK_KINDS.map((k) => `${k.label} ${result.counts[k.id]} 件`).join("、");
    notes.push(`機械検査で ${total} 件の違反があります(${byKind})。検証にかける前に直してください。\n${formatViolations(result.findings, 12, "")}`);
  }
  emit();
}

// Stop: ゲートを通らない限り終了させない。
async function stop(input) {
  const run = activeRun(input);
  if (!run || !run.mine) return;
  const { gate } = await import("./gate.mjs");
  const result = await gate(run.id, { source: "stop" });
  if (!result.allow) out({ decision: "block", reason: result.message });
}

// SubagentStop: 査読エージェントが review.json を正しく書くまで終わらせない。書けていれば取り込む。
async function subagentStop(input) {
  if (input.agent_type && !isReviewer(input.agent_type)) return;
  const id = currentRunId();
  if (!id) return;
  const state = readState(id);
  if (state.status !== "active" || state.reviewMode === "off" || !state.pending || !state.mechanical.pass) return;
  const { ingestReview } = await import("./gate.mjs");
  const got = ingestReview(id);
  if (got.ok) return;
  const label = state.seq;
  const count = (state.reviewRetry && state.reviewRetry.v === label ? state.reviewRetry.count : 0) + 1;
  const fresh = readState(id);
  fresh.reviewRetry = { v: label, count };
  if (count > 3) fresh.reviewLaunched = null; // 結果を受け取れないまま終わった。待つのをやめ、ゲートがもう一度査読を求める
  writeState(fresh);
  if (count > 3) return;
  out({ decision: "block", reason: `査読の結果をまだ受け取れていません。次を直して review.json を書き直してください。\n- ${got.errors.join("\n- ")}` });
}

const handlers = { prompt, guard, post, stop, "subagent-stop": subagentStop };

try {
  const handler = handlers[process.argv[2]];
  if (!handler) throw new Error(`unknown hook: ${process.argv[2]}`);
  await handler(await readStdin());
} catch (e) {
  // hook 自体の故障で作業を止めない。stderr に出して、ブロックしない終了コードで抜ける。
  process.stderr.write(`docloop hook error: ${String(e && e.stack ? e.stack : e).slice(0, 600)}\n`);
  process.exit(1);
}
