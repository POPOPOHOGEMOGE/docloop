#!/usr/bin/env node
// 実行を操作するコマンド。Skill の手順と、依頼者の両方が使う。
//   start [--slug 名前] [--review gate|advisory|off] [--max-review-fix N]
//   configure [--review gate|advisory|off] [--max-review-fix N]   最初に検証にかける前だけ
//   confirm-premise   依頼者が前提を確認したことを記録する
//   verify            ドラフトを検証にかけ、次にすることを表示する
//   status | open | record
//   theme             ドラフトのテーマ(style 要素)を theme/theme.css の内容に戻す
//   verdict approve|reject|abandon "コメント"   依頼者の判定を記録する
//   pause | resume [実行ID]
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { REVIEW_MODES, ROOT, appendLog, createRun, currentRunId, listRuns, normalizeMode, premiseHash, readState, runDir, setCurrentRun, writeState } from "./lib.mjs";

const [command, ...args] = process.argv.slice(2);
const rel = (file) => path.relative(process.cwd(), file).replace(/\\/g, "/");

function requireRun() {
  const id = currentRunId();
  if (!id) {
    console.error('進行中の実行がありません。`node harness/cli.mjs start` で始めてください。');
    process.exit(1);
  }
  return id;
}

function autoFixLimit(value) {
  const n = parseInt(value, 10);
  if (!(n >= 0)) throw new Error("--max-review-fix は 0 以上の整数");
  return n;
}

const summary = (state) => `査読: ${REVIEW_MODES[state.reviewMode]}(${state.reviewMode})${state.reviewMode === "gate" ? `、査読の不合格による自動修正の上限: ${state.maxReviewFix} 回` : ""}`;

async function main() {
  switch (command) {
    case "start": {
      const opts = { review: undefined, maxReviewFix: undefined, slug: undefined };
      // 依頼の原文は、ハーネスが依頼者の発言から記録する。オプション以外の引数は読まない。
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--review") opts.review = normalizeMode(args[++i]);
        else if (args[i] === "--slug") opts.slug = args[++i];
        else if (args[i] === "--max-review-fix") opts.maxReviewFix = autoFixLimit(args[++i]);
      }
      const state = createRun(opts);
      const dir = runDir(state.id);
      console.log(`実行を開始しました: ${state.id}`);
      console.log(`作業フォルダ: ${rel(dir)}`);
      console.log(summary(state));
      console.log(`次に書くもの: ${rel(path.join(dir, "premise.md"))}(前提。依頼者の確認を取る) → ${rel(path.join(dir, "report.html"))}(ドラフト。テーマ入りの雛形を置いてあるので、Read してから Edit で本文を書く)`);
      break;
    }
    case "configure": {
      const state = readState(requireRun());
      if (state.seq) throw new Error("進め方を変えられるのは、最初に検証にかける前だけです");
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--review") state.reviewMode = normalizeMode(args[++i]);
        else if (args[i] === "--max-review-fix") state.maxReviewFix = autoFixLimit(args[++i]);
      }
      writeState(state);
      appendLog(state.id, { type: "configured", reviewMode: state.reviewMode, maxReviewFix: state.maxReviewFix, via: "cli" });
      console.log(summary(state));
      break;
    }
    case "confirm-premise": {
      const { confirmPremise } = await import("./gate.mjs");
      confirmPremise(requireRun(), "cli");
      console.log("前提の確認を記録しました。premise.md を変えると、確認し直しになります。");
      break;
    }
    case "verify": {
      const { gate } = await import("./gate.mjs");
      const result = await gate(requireRun(), { source: "cli" });
      console.log(result.message);
      break;
    }
    case "status": {
      const id = requireRun();
      const s = readState(id);
      console.log(
        JSON.stringify(
          {
            id,
            status: s.status,
            version: s.pending ? null : s.v,
            waitingForReview: s.pending,
            mechanical: s.mechanical && { pass: s.mechanical.pass, counts: s.mechanical.counts },
            review: s.review && { pass: s.review.pass, average: s.review.average, must: s.review.must },
            premiseConfirmed: !!(s.premise && s.premise.hash === premiseHash(id)),
            reviewMode: s.reviewMode,
            maxReviewFix: s.maxReviewFix,
          },
          null,
          2,
        ),
      );
      break;
    }
    case "verdict": {
      const { recordVerdict } = await import("./gate.mjs");
      const state = recordVerdict(requireRun(), args[0], args.slice(1).join(" "));
      console.log(`依頼者の判定を記録しました: ${args[0]}(状態: ${state.status})`);
      if (args[0] === "reject") console.log("却下コメントに沿って report.html を修正し、changelog.md に対応を書いてから、verify で検証にかけてください。");
      break;
    }
    case "record":
    case "open": {
      const { writeRecord } = await import("./record.mjs");
      const file = writeRecord(requireRun());
      console.log(`作成記録: ${rel(file)}`);
      if (command === "open" && !process.env.DOCLOOP_NO_OPEN) {
        const opener = process.platform === "win32" ? ["cmd", ["/c", "start", "", file]] : process.platform === "darwin" ? ["open", [file]] : ["xdg-open", [file]];
        spawn(opener[0], opener[1], { detached: true, stdio: "ignore" }).unref();
      }
      break;
    }
    case "theme": {
      const { restoreTheme, themeIntact } = await import("./theme.mjs");
      const file = path.join(runDir(requireRun()), "report.html");
      const html = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      if (!html) throw new Error("report.html がありません");
      if (themeIntact(html)) console.log("テーマは theme/theme.css と一致しています。変更していません。");
      else {
        fs.writeFileSync(file, restoreTheme(html));
        console.log(`${rel(file)} のテーマを theme/theme.css の内容に戻しました。編集を続ける前に、ファイルを読み直してください。`);
      }
      break;
    }
    case "pause": {
      const state = readState(requireRun());
      state.sessionId = null;
      writeState(state);
      console.log("ゲートを外しました。`node harness/cli.mjs resume` で戻せます。");
      break;
    }
    case "resume": {
      const id = args[0] || currentRunId();
      if (!id || !listRuns().includes(id)) throw new Error(`実行が見つかりません。候補: ${listRuns().slice(-5).join(", ") || "なし"}`);
      setCurrentRun(id);
      console.log(`実行 ${id} を再開します(状態: ${readState(id).status})。作業フォルダ: ${rel(runDir(id))}`);
      break;
    }
    default:
      console.log(fs.readFileSync(path.join(ROOT, "harness", "cli.mjs"), "utf8").split("\n").slice(2, 10).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  }
}

main().catch((e) => {
  console.error(String(e.message || e));
  process.exit(1);
});
