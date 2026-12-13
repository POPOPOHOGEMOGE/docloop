// Claude Code の hook から呼ばれる入口。`node harness/hooks.mjs <prompt|guard|post|stop|subagent-stop>`。
// 入力は stdin の JSON、出力は stdout の JSON。進行中の実行がこのセッションのものでなければ何もしない。
import path from "node:path";
import fs from "node:fs";
import { PENDING, REVIEW_MODES, ROOT, appendLog, currentRunId, promptFile, readLog, readState, runDir, runsRoot, sha, versionDir, writeState } from "./lib.mjs";

const REVIEWER = "doc-reviewer";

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
  if (file && inside(file, path.join(runsRoot(), ".prompts"))) return deny("依頼者の発言の控えは、ハーネスだけが書きます。");
  const run = activeRun(input);
  if (!run) return;
  const tool = input.tool_name;
  if (tool === "Bash" || tool === "PowerShell") {
    if (cliCommand(input.tool_input && input.tool_input.command, "verdict|pause|confirm-premise")) {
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

  if (input.agent_type === REVIEWER) {
    const allowed = path.join(versionDir(run.id, PENDING), "review.json");
    if (norm(target) !== norm(allowed)) deny(`査読エージェントが書けるのは ${path.relative(ROOT, allowed).replace(/\\/g, "/")} だけです。`);
    return;
  }
  if (!run.mine) return;

  const protectedInRun = ["state.json", "log.jsonl", "trend.html", "request.md"].some((f) => norm(target) === norm(path.join(dir, f)));
  if (protectedInRun || inside(target, path.join(dir, "versions")) || inside(target, path.join(dir, ".drafts")) || norm(target) === norm(path.join(dir, "..", ".current"))) {
    return deny("実行の記録(状態、ログ、バージョンの控え、査読の結果)はハーネスだけが書きます。report.html を直して、検証にかけてください。");
  }
  const rules = [path.join(ROOT, "harness"), path.join(ROOT, ".claude"), path.join(ROOT, "docloop.config.json"), path.join(ROOT, ".textlintrc.json")];
  if (rules.some((r) => inside(target, r))) {
    return deny("実行中は検査の規則(harness、.claude、設定ファイル)を変更できません。規則ではなく文書を直してください。");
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

// 依頼者が選択肢で答えた内容を、作成エージェントを介さずに実行へ反映する。
async function applyAnswers(id, input) {
  const state = readState(id);
  if (state.sessionId !== input.session_id) return;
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

// UserPromptSubmit: 依頼者の発言を、そのまま控える。何も出力しない(出力すると、作成エージェントの文脈に入る)。
function prompt(input) {
  if (input.agent_type || typeof input.prompt !== "string" || !input.prompt.trim() || !input.session_id) return;
  const file = promptFile(input.session_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ts: new Date().toISOString(), text: input.prompt }));
}

// 実行を開始した直前の依頼者の発言を、依頼の原文として request.md に記録する。
// 発言の控えがないとき(hook が呼ばれない環境)は、start に渡された文字列のままにする。
function recordRequest(id, sessionId) {
  if (readLog(id).some((e) => e.type === "request")) return;
  const file = promptFile(sessionId);
  let text = "";
  if (fs.existsSync(file)) {
    text = String(JSON.parse(fs.readFileSync(file, "utf8")).text || "").replace(/^\s*\/\S*html-report\b[ \t]*/, "").trim();
    fs.rmSync(file, { force: true });
  }
  if (text) fs.writeFileSync(path.join(runDir(id), "request.md"), text + "\n");
  appendLog(id, { type: "request", via: text ? "prompt" : "argument" });
}

// PostToolUse: このセッションを実行に結び付ける。ドラフト(report.html)を書き換えたら、文章の機械検査の結果をその場で返す。
async function post(input) {
  if (input.agent_type) return;
  const id = currentRunId();
  if (!id) return;
  const tool = input.tool_name;
  if (tool === "AskUserQuestion") return applyAnswers(id, input);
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
  // ドラフトの検査の件数を記録する。同じ内容は二度数えない。検証にかけた内容は数えない。
  if (!fs.existsSync(report)) return;
  const hash = sha(report);
  const before = readState(id);
  if (hash === before.lastHash || (before.draft && before.draft.hash === hash)) return;
  const { runTextlint } = await import("./checks.mjs");
  const errors = (await runTextlint(report)).filter((f) => f.severity === "error");
  try {
    fs.mkdirSync(path.join(runDir(id), ".drafts"), { recursive: true });
    fs.mkdirSync(path.join(runDir(id), ".drafts", hash));
  } catch {
    return; // 同じ内容を別の hook がすでに記録した
  }
  const state = readState(id);
  state.draft = { hash, errors: errors.length };
  writeState(state);
  appendLog(id, { type: "draft", errors: errors.length });
  if (!errors.length) return;
  const lines = errors.slice(0, 8).map((f) => `- ${f.where}: ${f.message}${f.excerpt ? ` 「${f.excerpt}」` : ""}`);
  if (errors.length > 8) lines.push(`- ほか ${errors.length - 8} 件`);
  out({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: `文章の機械検査(textlint)で ${errors.length} 件の違反があります。検証にかける前に直してください。\n${lines.join("\n")}`,
    },
  });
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
  if (input.agent_type && input.agent_type !== REVIEWER) return;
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
