// 機械検査。AI を使わず、プログラムが決まった規則で行う決定論的な検査。同じ文書なら、何度やっても同じ結果になる。3種類あり、検査するものが違う。
//   文章: textlint(公開の規則集)
//   表示: ブラウザで開いて実測する
//   整合: HTML を読んで照合する
// 結果は、規則ごとの結果(rules)と、違反の一覧(findings)で返す。規則の一覧は、このファイルの末尾の ruleResults にある。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, loadConfig } from "./lib.mjs";

// 違反。kind は "種類:規則" の形で渡す(規則を省くと、種類と同じ名前になる)。
const finding = (kind, severity, where, message, extra = {}) => {
  const [category, check = category] = kind.split(":");
  return { category, check, severity, where, message, ...extra };
};

export async function runTextlint(file) {
  const { createLinter, loadTextlintrc } = await import("textlint");
  const descriptor = await loadTextlintrc({ configFilePath: path.join(ROOT, ".textlintrc.json") });
  const linter = createLinter({ descriptor });
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const result = await linter.lintText(text, "report.html");
  return result.messages.map((m) => {
    const line = lines[m.line - 1] || "";
    const start = Math.max(0, m.column - 1 - 12);
    const excerpt = line.slice(start, start + 48).replace(/<[^>]*>?/g, "").trim();
    return finding("textlint", m.severity === 2 ? "error" : "warning", `${m.line}行目`, m.message.split("\n")[0], {
      rule: (m.ruleId || "").replace(/^ja-technical-writing\//, ""),
      excerpt,
    });
  });
}

async function launchBrowser(channels) {
  const { chromium } = await import("playwright-core");
  let lastError;
  for (const channel of channels) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`ブラウザを起動できません(${channels.join(", ")}): ${String(lastError).slice(0, 200)}`);
}

// ページ内で実行する。表示の計測値と、整合の検査の材料をまとめて返す。
function collectFromPage() {
  const doc = document.documentElement;
  const bodyText = (document.body ? document.body.innerText : "").replace(/\s+/g, "");
  let smallText = 0;
  for (const el of document.querySelectorAll("body *")) {
    const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
    if (own && parseFloat(getComputedStyle(el).fontSize) < 11) smallText++;
  }
  const metrics = {
    title: document.title,
    lang: doc.getAttribute("lang") || "",
    textLength: bodyText.length,
    h1: document.querySelectorAll("h1").length,
    headings: document.querySelectorAll("h1,h2,h3").length,
    imagesWithoutAlt: document.querySelectorAll("img:not([alt])").length,
    smallTextElements: smallText,
    scrollWidth: doc.scrollWidth,
    clientWidth: doc.clientWidth,
  };

  // 同じ数値の一致(申告に基づく照合): 作成エージェントが data-fig="キー" を付けた数値は、同じキーならどこでも同じ値でなければならない。
  const figures = {};
  for (const el of document.querySelectorAll("[data-fig]")) {
    const key = el.getAttribute("data-fig").trim();
    const value = el.textContent.replace(/[\s,，]/g, "").replace(/％/g, "%");
    (figures[key] ||= []).push(value);
  }

  // 表の合計(申告に基づく照合): 作成エージェントが data-total を付けた行の数値が、他の行の合計と一致するか。
  const toNumber = (s) => {
    const t = (s || "").replace(/[\s,，]/g, "").replace(/[%％円万億千件人時間名社倍]+$/g, "").replace(/^[¥￥約]/, "");
    return /^-?\d+(\.\d+)?$/.test(t) ? { value: parseFloat(t), decimals: (t.split(".")[1] || "").length } : null;
  };
  const tables = [];
  let totalTables = 0;
  document.querySelectorAll("table").forEach((table, index) => {
    const total = table.querySelector("tr[data-total]");
    if (!total) return;
    const rows = Array.from(table.querySelectorAll("tbody tr")).filter((r) => r !== total);
    const label = (table.caption && table.caption.innerText.trim()) || `${index + 1}番目の表`;
    if ([total, ...rows].some((r) => Array.from(r.cells).some((c) => c.colSpan > 1))) return;
    totalTables++;
    Array.from(total.cells).forEach((cell, col) => {
      const t = toNumber(cell.innerText);
      if (!t) return;
      const values = rows.map((r) => toNumber(r.cells[col] && r.cells[col].innerText)).filter(Boolean);
      if (values.length < 2) return;
      const sum = values.reduce((a, v) => a + v.value, 0);
      tables.push({ label, column: col + 1, total: t.value, sum, decimals: t.decimals });
    });
  });

  // ページ内リンクの行き先。
  const brokenAnchors = [];
  for (const a of document.querySelectorAll('a[href^="#"]')) {
    const id = decodeURIComponent(a.getAttribute("href").slice(1));
    if (id && !document.getElementById(id)) brokenAnchors.push("#" + id);
  }

  const examined = {
    figureKeys: Object.keys(figures).length,
    figureKeysRepeated: Object.values(figures).filter((v) => v.length > 1).length,
    totalTables,
    totalColumns: tables.length,
    anchors: document.querySelectorAll('a[href^="#"]').length,
    sections: document.querySelectorAll("h2").length,
  };
  return { metrics, figures, tables, brokenAnchors, examined };
}

export async function runBrowserChecks(file, { outDir, config = loadConfig() } = {}) {
  const findings = [];
  const viewports = {};
  let data;
  const browser = await launchBrowser(config.browserChannels);
  try {
    const sizes = [
      { name: "desktop", width: 1280, height: 800 },
      { name: "mobile", width: 390, height: 844 },
    ];
    for (const vp of sizes) {
      const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      const errors = [];
      const external = [];
      let requests = 0;
      page.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 200)));
      page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
      await page.route("**/*", (route) => {
        const url = route.request().url();
        requests++;
        if (/^(file|data|blob|about):/.test(url)) return route.continue();
        external.push(url.slice(0, 160));
        return route.abort();
      });
      await page.goto(pathToFileURL(file).href, { waitUntil: "load", timeout: 30000 });
      await page.waitForTimeout(200);
      const collected = await page.evaluate(collectFromPage);
      const m = collected.metrics;
      const overflow = Math.max(0, m.scrollWidth - m.clientWidth);
      viewports[vp.name] = { ...m, width: vp.width, horizontalOverflowPx: overflow, consoleErrors: errors.length, requests, externalRequests: [...new Set(external)] };
      if (vp.name === "desktop") data = collected;
      if (outDir) {
        await page.screenshot({ path: path.join(outDir, `${vp.name}.jpg`), type: "jpeg", quality: 60, fullPage: vp.name === "desktop" });
      }
      await page.close();

      const at = `${vp.name}(${vp.width}px)`;
      if (overflow > 1) findings.push(finding("render:overflow", "error", at, `横スクロールが出ています(${overflow}px のはみ出し)`));
      if (errors.length) findings.push(finding("render:console", "error", at, `コンソールエラーが ${errors.length} 件あります: ${errors[0]}`));
      if (external.length) {
        findings.push(finding("render:external", "error", at, `外部リソースを読み込もうとしています: ${[...new Set(external)].slice(0, 3).join(", ")}`));
      }
    }
  } finally {
    await browser.close();
  }

  const d = data.metrics;
  if (!d.title) findings.push(finding("render:title", "error", "head", "<title> が空です"));
  if (d.h1 === 0) findings.push(finding("render:h1", "error", "body", "h1 がありません"));
  if (d.h1 > 1) findings.push(finding("render", "warning", "body", `h1 が ${d.h1} 個あります`));
  if (d.textLength < config.minTextLength) findings.push(finding("render:length", "error", "body", `本文が短すぎます(${d.textLength} 文字)`));
  if (d.lang.toLowerCase().slice(0, 2) !== "ja") findings.push(finding("render", "warning", "html", `lang が ja ではありません("${d.lang}")`));
  if (d.imagesWithoutAlt) findings.push(finding("render", "warning", "body", `alt のない img が ${d.imagesWithoutAlt} 個あります`));
  if (d.smallTextElements) findings.push(finding("render", "warning", "body", `11px 未満の文字が ${d.smallTextElements} 要素あります`));

  for (const [key, values] of Object.entries(data.figures)) {
    const distinct = [...new Set(values)];
    if (distinct.length > 1) {
      findings.push(finding("consistency:figures", "error", `data-fig="${key}"`, `同じキーの値が食い違っています: ${distinct.join(" と ")}`));
    }
  }
  for (const t of data.tables) {
    const tolerance = 0.5 * Math.pow(10, -t.decimals) + 1e-9;
    if (Math.abs(t.sum - t.total) > tolerance) {
      const sum = Number(t.sum.toFixed(Math.max(t.decimals, 2)));
      findings.push(finding("consistency:totals", "error", `${t.label} ${t.column}列目`, `合計行は ${t.total} ですが、各行を足すと ${sum} です`));
    }
  }
  for (const href of [...new Set(data.brokenAnchors)]) {
    findings.push(finding("consistency:anchors", "error", `リンク ${href}`, "ページ内リンクの行き先がありません"));
  }
  return { findings, viewports, examined: data.examined };
}

// 検証にかけた文書1つに対する、機械検査の全体。違反が許容内かどうか(pass)と、種類ごとの違反件数を返す。
export async function runMechanical(file, { outDir } = {}) {
  const config = loadConfig();
  const findings = [];
  let viewports = {};
  let examined = null;
  try {
    findings.push(...(await runTextlint(file)));
  } catch (e) {
    findings.push(finding("textlint", "error", "検査", `textlint を実行できませんでした: ${String(e).slice(0, 200)}`));
  }
  try {
    const browser = await runBrowserChecks(file, { outDir, config });
    findings.push(...browser.findings);
    viewports = browser.viewports;
    examined = browser.examined;
  } catch (e) {
    findings.push(finding("render:browser", "error", "検査", `表示検証を実行できませんでした: ${String(e).slice(0, 200)}`));
  }
  const count = (category, severity) => findings.filter((f) => f.category === category && f.severity === severity).length;
  const counts = {
    textlint: count("textlint", "error"),
    render: count("render", "error"),
    consistency: count("consistency", "error"),
    warnings: findings.filter((f) => f.severity === "warning").length,
  };
  const pass = counts.textlint <= config.textlintMaxErrors && counts.render === 0 && counts.consistency === 0;
  return { pass, counts, rules: ruleResults(findings, viewports, examined, config), findings, viewports, examined };
}

// 規則ごとの結果。規則の名前は、プログラムが実際に確かめていることをそのまま書く。
// target は、その規則が調べたものと、その数。empty は、調べるものが文書になかったこと。violations は、その規則の違反件数。
function ruleResults(findings, viewports, examined, config) {
  const violations = (check) => findings.filter((f) => f.severity === "error" && f.check === check).length;
  const rule = (kind, check, name, target, empty = false) => ({ kind, check, name, target, empty, violations: violations(check) });
  const d = viewports.desktop;
  const body = d ? `本文 ${d.textLength.toLocaleString("ja-JP")} 文字` : "本文";
  const rules = [rule("textlint", "textlint", "textlint(preset-ja-technical-writing)の規則に違反しない", body)];
  if (!d || !examined) return [...rules, rule("render", "browser", "ブラウザで開ける", "文書")];
  const loads = Object.values(viewports);
  return [
    ...rules,
    rule("render", "overflow", "横スクロールが出ない", `表示幅 ${loads.map((v) => `${v.width}px`).join("、")}`),
    rule("render", "console", "読み込み時にコンソールエラーが出ない", `読み込み ${loads.length} 回`),
    rule("render", "external", "外部リソースを読み込まない", `読み込み時のリクエスト ${loads.reduce((n, v) => n + v.requests, 0)} 件`),
    rule("render", "title", "title が空でない", "title 要素"),
    rule("render", "h1", "h1 がある", `h1 要素 ${d.h1} 個`),
    rule("render", "length", `本文が ${config.minTextLength} 文字以上ある`, body),
    rule("consistency", "anchors", "ページ内リンクの行き先がある", `ページ内リンク ${examined.anchors} 件`, examined.anchors === 0),
    rule("consistency", "figures", "作成エージェントが同じ値と申告した数値が、どの箇所でも一致する", `申告 ${examined.figureKeysRepeated} 組`, examined.figureKeysRepeated === 0),
    rule("consistency", "totals", "作成エージェントが合計と申告した行が、各行の和と一致する", `申告 ${examined.totalColumns} 列`, examined.totalColumns === 0),
  ];
}
