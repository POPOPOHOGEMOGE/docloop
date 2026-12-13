// ゲート。実行の状態を見て「終了してよいか、次に何をするか」を決める。
// Stop hook と `cli.mjs verify` の両方がここを通る。機械検査と査読の結果の扱い、バージョンの採番はここだけが決める。
//
// 流れ: ドラフト → 検証にかける(機械検査 → 査読) → 止まったら自動修正 → 通るか上限に達したら、依頼者に引き渡す。
// 機械検査は決定論的で、結果は「違反」の有無。査読は AI の判断で、結果は「合格」「不合格」。この2つを同じ言葉で呼ばない。
// 機械検査を通った文書の控えがバージョンになる。番号は2桁で、どこで止まったかで決まる(lib.mjs の nextVersion)。
// 機械検査に違反がある文書は、バージョンにしない。ドラフトの検査と同じ1点として記録し、直させる。
import fs from "node:fs";
import path from "node:path";
import { CHECK_KINDS, CRITERIA, PENDING, appendLog, loadConfig, nextVersion, premiseHash, premiseTitle, readLog, readState, runDir, sha, stillScaffold, versionDir, writeState } from "./lib.mjs";
// 判定の質問と選択肢の名前(VERDICT_QUESTION、VERDICT_LABELS)は lib.mjs にあり、hook が回答の読み取りに使う。
import { runMechanical } from "./checks.mjs";
import { writeRecord } from "./record.mjs";

const allow = (stage, message) => ({ allow: true, stage, message });
const block = (stage, message) => ({ allow: false, stage, message });

function rel(file) {
  return path.relative(process.cwd(), file).replace(/\\/g, "/");
}

const severityLabel = (s) => (s === "must" ? "修正必須" : "修正推奨");

// 機械検査の結果の言い方。合否ではなく、違反の件数で言う。
function mechanicalText(m) {
  const n = CHECK_KINDS.reduce((a, k) => a + (m.counts[k.id] || 0), 0);
  return n === 0 ? "違反なし" : m.pass ? `違反 ${n} 件(許容内)` : `違反 ${n} 件`;
}

// 査読の結果の言い方。
function reviewText(state) {
  if (state.reviewMode === "off") return "査読はなし";
  const r = state.review && state.review.seq === state.seq ? state.review : null;
  if (!r) return "査読には進んでいません";
  return `査読は${r.pass ? "合格" : "不合格"}(平均 ${r.average}、修正必須 ${r.must} 件、修正推奨 ${r.findings.length - r.must} 件)${state.reviewMode === "advisory" ? "。査読は示唆の扱いで、引き渡しの条件にしていません" : ""}`;
}

export function formatViolations(findings, limit = 15, rest = "(checks.json に全件あります)") {
  const errors = findings.filter((f) => f.severity === "error");
  const lines = errors.slice(0, limit).map((f) => {
    const tag = (CHECK_KINDS.find((k) => k.id === f.category) || {}).label || f.category;
    return `- [${tag}] ${f.where}: ${f.message}${f.excerpt ? ` 「${f.excerpt}」` : ""}`;
  });
  if (errors.length > limit) lines.push(`- ほか ${errors.length - limit} 件${rest}`);
  return lines.join("\n");
}

// 査読エージェントが書いた review.json を確かめて取り込む。合否は査読エージェントの申告ではなく、採点と指摘の重さからここで計算する。
export function ingestReview(id) {
  const state = readState(id);
  if (!state.seq) return { ok: false, errors: ["まだ検証にかけた文書がありません"] };
  if (state.review && state.review.seq === state.seq) return { ok: true, review: state.review };
  const file = path.join(versionDir(id, state.v), "review.json");
  if (!fs.existsSync(file)) return { ok: false, missing: true, errors: [`${rel(file)} がありません`] };

  const errors = [];
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    return { ok: false, errors: [`review.json が JSON として読めません: ${String(e.message).slice(0, 120)}`] };
  }
  const scores = {};
  for (const c of CRITERIA) {
    const v = data.scores && data.scores[c.id];
    if (!Number.isInteger(v) || v < 1 || v > 5) errors.push(`scores.${c.id} は 1〜5 の整数にする`);
    else scores[c.id] = v;
  }
  const findings = Array.isArray(data.findings) ? data.findings : [];
  if (findings.length > 5) errors.push("findings は最大5件にする");
  for (const f of findings) {
    if (!f || !f.where || !f.problem || !f.fix) errors.push("findings の各項目には where、problem、fix が必要");
    else if (f.severity !== "must" && f.severity !== "should") errors.push('findings の各項目には severity("must" か "should")が必要');
  }
  // 依頼者への確認事項。依頼者の言葉に従った結果、読者が困ると査読エージェントが見た箇所。指摘とは別で、合否に影響しない。
  const confirmations = Array.isArray(data.confirmations) ? data.confirmations : [];
  if (confirmations.length > 3) errors.push("confirmations は最大3件にする");
  if (confirmations.some((c) => !c || !c.where || !c.instruction || !c.concern)) errors.push("confirmations の各項目には where、instruction、concern が必要");
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };

  const config = loadConfig();
  const values = Object.values(scores);
  const average = Math.round((values.reduce((a, v) => a + v, 0) / values.length) * 100) / 100;
  const must = findings.filter((f) => f.severity === "must").length;
  const pass = values.every((v) => v >= config.reviewMinEach) && average >= config.reviewMinAverage && must === 0;
  if (!pass && findings.length === 0) {
    return { ok: false, errors: ["合格条件を満たさない採点なのに findings が空です。直すべき点を挙げる"] };
  }
  const review = {
    seq: state.seq,
    pass,
    average,
    scores,
    must,
    findings: findings
      .map((f) => ({ severity: f.severity, where: String(f.where), problem: String(f.problem), fix: String(f.fix) }))
      .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "must" ? -1 : 1)),
    confirmations: confirmations.map((c) => ({ where: String(c.where), instruction: String(c.instruction), concern: String(c.concern) })),
    summary: String(data.summary || ""),
  };
  state.review = review;
  writeState(state);
  appendLog(id, { type: "review", ...review });
  return { ok: true, review };
}

// 結果が出た控えに番号を付ける。どこで止まったか(reached)で、上がる桁が決まる。
function assignVersion(id, state, reached, extra = {}) {
  const num = nextVersion(state.num, reached);
  const label = num.join(".");
  const from = versionDir(id, PENDING);
  const to = versionDir(id, label);
  fs.rmSync(to, { recursive: true, force: true });
  try {
    fs.renameSync(from, to);
  } catch {
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
  state.num = num;
  state.v = label;
  state.pending = false;
  appendLog(id, { type: "version", seq: state.seq, v: label, reached, ...extra });
  return label;
}

// 依頼者の却下のコメントを、記録から原文のまま1つのファイルに書き出す。査読エージェントに、前提と並ぶ物差しとして渡す。
// 却下の指示に従った箇所を、査読エージェントが知らずに指摘しないようにするため。
function writeRejections(id) {
  const rejects = readLog(id).filter((e) => e.type === "verdict" && e.verdict === "reject" && (e.comment || "").trim());
  if (!rejects.length) return null;
  const file = path.join(runDir(id), "rejections.md");
  fs.writeFileSync(file, `# 依頼者の却下のコメント\n\n${rejects.map((e) => `## バージョン ${e.v} の却下\n\n${e.comment.trim()}\n`).join("\n")}`);
  return file;
}

function reviewRequest(id, state) {
  const dir = versionDir(id, state.v);
  const rejections = writeRejections(id);
  return [
    `機械検査は${mechanicalText(state.mechanical)}でした。次は査読です。この文書のバージョンの番号は、査読の結果が出てから決まります。`,
    "doc-reviewer サブエージェントを起動し、完了の通知を待ってください。渡すのは次の" + (rejections ? 4 : 3) + "つのパスだけです。経緯、意図、前回の査読結果は伝えないでください。",
    `- 依頼者が確認した前提: ${rel(path.join(runDir(id), "premise.md"))}`,
    ...(rejections ? [`- 依頼者の却下のコメント: ${rel(rejections)}`] : []),
    `- 査読する文書: ${rel(path.join(dir, "report.html"))}(画面: ${rel(path.join(dir, "desktop.jpg"))}、${rel(path.join(dir, "mobile.jpg"))})`,
    `- 結果の書き出し先: ${rel(path.join(dir, "review.json"))}`,
    "完了の通知が来たら、もう一度 `node harness/cli.mjs verify` を実行してください。",
  ].join("\n");
}

// 機械検査に違反があって受け付けなかった文書の、検査の結果。
const refusedFile = (id) => path.join(runDir(id), ".drafts", "refused.json");

// 自動修正を、作成エージェントに求める文面。
function autofixMessage(id, state) {
  const verify = "もう一度 `node harness/cli.mjs verify` を実行してください。";
  if (state.stopped === "mechanical") {
    const checks = JSON.parse(fs.readFileSync(refusedFile(id), "utf8"));
    const c = checks.counts;
    return [
      `機械検査で違反が見つかりました(${CHECK_KINDS.map((k) => `${k.label} ${c[k.id] || 0} 件`).join("、")})。違反のある文書は、バージョンになりません。自動修正してください。`,
      formatViolations(checks.findings, 15, ""),
      `report.html を直してから、${verify}機械検査の違反は、なくなるまで直します(この回を含めてあと ${loadConfig().maxMechanicalFix - state.fixes.mechanical + 1} 回で消えなければ、違反が残ったまま依頼者に引き渡します)。`,
    ].join("\n");
  }
  const r = state.review;
  const low = CRITERIA.filter((c) => r.scores[c.id] < loadConfig().reviewMinEach).map((c) => `${c.label} ${r.scores[c.id]}点`);
  return [
    `バージョン ${state.v}: 機械検査は${mechanicalText(state.mechanical)}でしたが、査読で不合格です(平均 ${r.average}${r.must ? `、修正必須 ${r.must} 件` : ""}${low.length ? `、点数が足りない観点: ${low.join("、")}` : ""})。自動修正してください。`,
    ...r.findings.map((f) => `- [${severityLabel(f.severity)}] ${f.where}: ${f.problem} → ${f.fix}`),
    ...((r.confirmations || []).length ? [`依頼者への確認事項が ${r.confirmations.length} 件あります。これは直さず、引き渡しのときに依頼者に伝えます。`] : []),
    `「修正必須」の指摘はすべて直し、「修正推奨」の指摘は無理なく直せるものだけ直してください。指摘のない部分は作り直さず、changelog.md に対応を書いてから、${verify}査読の不合格による自動修正は、この回を含めて残り ${state.maxReviewFix - state.fixes.review + 1} 回。`,
  ].join("\n");
}

// 判定の尋ね方。選択肢の名前は、ハーネスが回答から読み取る。
function verdictAsk(state) {
  return [
    `報告のあと、AskUserQuestion で依頼者の判定を尋ねる。質問は「バージョン ${state.v} を承認しますか?」、見出しは「判定」。選択肢は次の3つで、名前と説明はこのとおりにする。`,
    "   - 「承認」: 説明「このバージョンを最終版にします。」",
    "   - 「却下」: 説明「直したい点を、その他の欄に書いてください。選ぶだけでも構いません。その場合は、次の発言で伝えてください。」",
    "   - 「中止」: 説明「文書を採用せず、この実行を終えます。」",
    "   回答は、ハーネスが直接読んで記録し、記録したことを知らせる。知らせが返らない場合(選択肢で尋ねられない環境を含む)だけ、依頼者の返事を受けてから `node harness/cli.mjs verdict approve|reject|abandon \"コメント\"` を実行する(依頼者に許可の確認が出ます)。",
  ].join("\n");
}

function handoffMessage(id, state) {
  const record = writeRecord(id);
  const limit = state.status === "escalated";
  const r = state.review && state.review.seq === state.seq ? state.review : null;
  const results = `機械検査は${mechanicalText(state.mechanical)}、${reviewText(state)}`;
  const asks = (r && r.confirmations) || [];
  const head = limit
    ? state.limit === "mechanical"
      ? `機械検査の違反が、自動修正を ${loadConfig().maxMechanicalFix} 回しても残っています。違反が残ったまま(${results})、バージョン ${state.v} として依頼者に引き渡し、判断を仰ぎます。`
      : `査読の不合格による自動修正の上限(${state.maxReviewFix} 回)に達しました。査読が不合格のまま(${results})、バージョン ${state.v} として依頼者に引き渡し、判断を仰ぎます。`
    : `バージョン ${state.v}: 機械検査は${mechanicalText(state.mechanical)}、${reviewText(state)}。依頼者に引き渡します。`;
  return [
    head,
    ...(r ? r.findings.map((f) => `- [査読・${severityLabel(f.severity)}] ${f.where}: ${f.problem}`) : []),
    ...asks.map((c) => `- [査読・依頼者への確認事項] ${c.where}: 「${c.instruction}」に従った結果、${c.concern}`),
    `作成記録: ${rel(record)}`,
    "次のことをしてください。",
    "1. `node harness/cli.mjs open` で作成記録をブラウザに開く。",
    limit
      ? "2. 残っている問題を、機械検査の違反と査読の指摘に分けて依頼者に伝え、このまま受け入れるか(approve)、指示を付けて続けるか(reject)、打ち切るか(abandon)を尋ねる。"
      : `2. 文書と経過を3〜5行で依頼者に報告し、${r && r.findings.length ? "査読の指摘を重さの順に伝えたうえで、" : ""}承認か却下かを尋ねる。機械検査の結果と査読の結果は、分けて伝える。`,
    ...(asks.length ? ["   査読エージェントが挙げた依頼者への確認事項は、指摘とは分けて、そのまま伝える。直すかどうかは、依頼者が決める。"] : []),
    `3. ${verdictAsk(state)}`,
  ].join("\n");
}

export async function gate(id, { mechanical = runMechanical, source = "cli" } = {}) {
  let state = readState(id);
  const dir = runDir(id);
  const report = path.join(dir, "report.html");
  if (state.status === "approved" || state.status === "abandoned") return allow("closed", "この実行は終了しています。");

  const finish = (result) => {
    // Stop hook が同じ理由で止め続けたら、無限に回さず依頼者に返す。
    if (source === "stop" && !result.allow) {
      const key = `${result.stage}:${state.seq}:${state.lastHash}`;
      const count = state.stall && state.stall.key === key ? state.stall.count + 1 : 1;
      state.stall = { key, count };
      if (count > 3) {
        appendLog(id, { type: "stalled", stage: result.stage });
        state.stall = null;
        writeState(state);
        return allow("stalled", "同じ理由で止まり続けたため、ゲートを解除しました。");
      }
    } else if (result.allow || source === "stop") {
      state.stall = null;
    }
    writeState(state);
    return result;
  };

  if (!fs.existsSync(path.join(dir, "premise.md"))) {
    return finish(block("premise-missing", `${rel(path.join(dir, "premise.md"))} がまだありません。依頼を整理して、前提を premise.md に書いてください。`));
  }
  if (!premiseTitle(id)) {
    return finish(block("premise-missing", `${rel(path.join(dir, "premise.md"))} の1行目に、何についての文書かを表す題を「# 題」の形で書いてください。`));
  }
  if (loadConfig().confirmPremise && (!state.premise || state.premise.hash !== premiseHash(id))) {
    return finish(
      block(
        "premise",
        [
          state.premise ? "前提(premise.md)が、依頼者の確認の後に変わっています。確認し直してください。" : "前提(premise.md)を、まだ依頼者が確認していません。本文を書く前に確認を取ってください。",
          "AskUserQuestion で、見出しを「前提の確認」にして前提を示し、選択肢「この前提で進める」「前提を直す」で尋ねます。「この前提で進める」が選ばれると、ハーネスが確認を記録します。",
          "尋ねたのに記録されない場合は `node harness/cli.mjs confirm-premise` を実行してください(依頼者に許可の確認が出ます)。",
        ].join("\n"),
      ),
    );
  }
  if (!fs.existsSync(report)) {
    return finish(block("draft", `${rel(report)} がまだありません。前提に従ってドラフトを書いてください。`));
  }
  if (stillScaffold(state, report)) {
    return finish(block("draft", `${rel(report)} は、まだハーネスが置いた雛形のままです。Read してから、Edit で title と main の中に本文を書いてください。テーマの style 要素は書き換えません。`));
  }

  const hash = sha(report);
  const handed = state.status === "awaiting_approval" || state.status === "escalated";
  if (handed && hash !== state.lastHash) {
    // 引き渡したバージョンは、依頼者の判定が出るまで動かさない。
    return finish(
      block(
        "frozen",
        `バージョン ${state.v} を依頼者に引き渡した後に、文書が変わっています。依頼者の判定がないまま、次のバージョンには進めません。依頼者の指示で直したのなら \`node harness/cli.mjs verdict reject "指示の内容"\` で却下として記録してから検証にかけてください。そうでなければ、文書を引き渡した内容(${rel(path.join(versionDir(id, state.v), "report.html"))})に戻してください。`,
      ),
    );
  }
  if (!handed && hash !== state.lastHash) {
    // 新しい内容を検証にかける。控えを取り、まず機械検査を走らせる。
    if (state.pending) appendLog(id, { type: "discarded", seq: state.seq }); // 査読の結果を待たずに書き換えられた控えは、番号を付けずに捨てる
    const out = versionDir(id, PENDING);
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    fs.copyFileSync(report, path.join(out, "report.html"));
    const result = await mechanical(path.join(out, "report.html"), { outDir: out });
    state.lastHash = hash;
    state.review = null;
    state.requireChange = false;
    state.handoffNotified = false;
    if (!result.pass && state.fixes.mechanical < loadConfig().maxMechanicalFix) {
      // 違反がある文書は、バージョンにしない。ドラフトの検査と同じ1点として記録し、自動修正に回す。
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(refusedFile(id)), { recursive: true });
      fs.writeFileSync(refusedFile(id), JSON.stringify(result, null, 2) + "\n");
      if (!(state.draft && state.draft.hash === hash)) appendLog(id, { type: "draft", counts: result.counts, at: "verify" });
      state.draft = { hash, counts: result.counts };
      state.pending = false;
      state.stopped = "mechanical";
      state.fixes.mechanical += 1;
    } else {
      // 機械検査を通った(または、安全弁の回数に達した)。番号は、査読か引き渡しの結果が出てから付ける。
      state.seq += 1;
      state.v = PENDING;
      state.pending = true;
      state.stopped = null;
      fs.writeFileSync(path.join(out, "checks.json"), JSON.stringify(result, null, 2) + "\n");
      state.mechanical = { seq: state.seq, pass: result.pass, counts: result.counts };
      appendLog(id, {
        type: "mechanical",
        seq: state.seq,
        hash,
        pass: result.pass,
        counts: result.counts,
        findings: result.findings.filter((f) => f.severity === "error").slice(0, 30),
      });
    }
    writeState(state);
  } else if (!handed && state.requireChange) {
    return finish(block("rejected", "依頼者の却下コメントに、まだ対応していません。コメントに沿って report.html を修正し、changelog.md に対応を書いてください。"));
  }

  // 自動修正の回数は、機械検査と査読で別に数える。機械検査は安全弁(設定)、査読は依頼者が選んだ回数。
  const overReview = state.fixes.review >= state.maxReviewFix;
  // 依頼者に引き渡す。1桁目が上がる。
  const handoff = (limit = null) => {
    if (state.pending) {
      assignVersion(id, state, "requester", limit ? { limit } : {});
      state.fixes = { mechanical: 0, review: 0 };
      state.limit = limit;
      state.status = limit ? "escalated" : "awaiting_approval";
      state.rejectPending = false;
    }
    if (state.handoffNotified) {
      return finish(allow(state.status, `バージョン ${state.v} を引き渡し、依頼者の${state.status === "escalated" ? "判断" : "承認"}待ちです。`));
    }
    state.handoffNotified = true;
    writeState(state);
    return finish(block("handoff", handoffMessage(id, state)));
  };
  // 自動修正に回す。査読で不合格になった文書は、2桁目が上がったバージョンになる。
  const stop = () => {
    if (state.pending) {
      assignVersion(id, state, "review");
      state.stopped = "review";
      state.fixes.review += 1;
    }
    return finish(block(`autofix-${state.stopped}`, autofixMessage(id, state)));
  };

  if (handed) return handoff();
  if (!state.pending) return stop(); // 違反や指摘が、まだ直されていない

  // 違反が残ったままここに来るのは、安全弁の回数に達したときだけ。
  if (!state.mechanical.pass) return handoff("mechanical");

  if (state.reviewMode !== "off") {
    if (!state.review || state.review.seq !== state.seq) {
      const got = ingestReview(id);
      state = readState(id);
      if (!got.ok) {
        // 査読エージェントが動いている間は、完了の通知を待てるように、終了を止めない。
        if (source === "stop" && state.reviewLaunched === state.seq) return finish(allow("review-wait", "査読エージェントの完了を待っています。"));
        const message = got.missing
          ? reviewRequest(id, state)
          : `査読の結果(review.json)に不備があります。doc-reviewer にもう一度査読させてください。\n- ${got.errors.join("\n- ")}`;
        return finish(block("review", message));
      }
    }
    if (!state.review.pass && state.reviewMode === "gate") return overReview ? handoff("review") : stop();
  }

  return handoff();
}

// 依頼者が前提を確認したことを記録する。確認した時点の premise.md の内容に結び付ける。
export function confirmPremise(id, via) {
  const state = readState(id);
  const hash = premiseHash(id);
  if (!hash) throw new Error("premise.md がまだありません");
  if (state.premise && state.premise.hash === hash) return state;
  state.premise = { hash, via };
  writeState(state);
  appendLog(id, { type: "premise", via });
  return state;
}

// 依頼者の判定を記録する。対象は、引き渡したバージョン(x.0)。
export function recordVerdict(id, verdict, comment = "", via = "cli") {
  const state = readState(id);
  if (!["approve", "reject", "abandon"].includes(verdict)) throw new Error("verdict は approve、reject、abandon のいずれか");
  if (!["awaiting_approval", "escalated"].includes(state.status)) {
    throw new Error(`いまの状態(${state.status})では判定を記録できません。先に verify で検証にかけ、依頼者に引き渡してください。`);
  }
  if (verdict === "reject" && !comment.trim()) throw new Error("却下にはコメント(何を直すか)が必要です");
  appendLog(id, {
    type: "verdict",
    verdict,
    comment,
    via, // dialog: 選択肢への回答、prompt: 依頼者の発言、cli: verdict コマンド
    v: state.v,
    limitReached: state.status === "escalated",
    mechanicalPassed: !!(state.mechanical && state.mechanical.pass),
    reviewPassed: state.reviewMode !== "off" && state.review ? state.review.pass : null,
  });
  state.rejectPending = false;
  if (verdict === "approve") state.status = "approved";
  if (verdict === "abandon") state.status = "abandoned";
  if (verdict === "reject") {
    state.status = "active";
    state.requireChange = true;
    state.handoffNotified = false;
  }
  writeState(state);
  writeRecord(id);
  return state;
}
