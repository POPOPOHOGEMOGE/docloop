// 実行例の report.html と record.html を、PDF に変換する。
// GitHub は、リポジトリの中の HTML を画面として表示しないので、README からは PDF にリンクする。
// 使い方: node examples/to-pdf.mjs 実行ID 短い名前
//   例: node examples/to-pdf.mjs 20261214-132948-harness-bitter-lesson harness-bitter-lesson
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const [id, name] = process.argv.slice(2);
if (!id || !name) throw new Error("使い方: node examples/to-pdf.mjs 実行ID 短い名前");
const config = JSON.parse(fs.readFileSync(path.join(here, "..", "docloop.config.json"), "utf8"));

let browser;
for (const channel of config.browserChannels) {
  try { browser = await chromium.launch({ channel }); break; } catch { /* 次のブラウザを試す */ }
}
if (!browser) throw new Error("ブラウザを起動できません。");

fs.mkdirSync(path.join(here, "pdf"), { recursive: true });
const WIDTH = 1280;
for (const kind of ["report", "record"]) {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: 900 }, colorScheme: "light" });
  await page.goto(pathToFileURL(path.join(here, id, `${kind}.html`)).href);
  // 画面と同じ見た目で、途中で区切らず、1ページにする。
  await page.emulateMedia({ media: "screen", colorScheme: "light" });
  const height = await page.evaluate(async () => {
    // 折りたたまれた部分は、PDF では開けないので、開いておく。
    for (const d of document.querySelectorAll("details")) d.open = true;
    // フォルダの中のファイルへのリンクは、PDF では行き先がないので、外す。
    for (const a of document.querySelectorAll("a[href]")) if (!/^https?:/.test(a.getAttribute("href"))) a.removeAttribute("href");
    // 開いた部分の画像が読み込まれてから、高さを測る。
    // 画面の外の画像は、そのままでは読み込まれないので、すぐ読み込む指定に変える。10秒たっても終わらなければ、待つのをやめる。
    const loaded = [...document.images].map((img) => { img.loading = "eager"; return img.complete ? null : new Promise((done) => { img.onload = img.onerror = done; }); });
    await Promise.race([Promise.all(loaded), new Promise((done) => setTimeout(done, 10000))]);
    return Math.ceil(document.documentElement.scrollHeight);
  });
  const out = path.join(here, "pdf", `${name}-${kind}.pdf`);
  await page.pdf({ path: out, width: `${WIDTH}px`, height: `${height + 1}px`, printBackground: true, margin: { top: "0", right: "0", bottom: "0", left: "0" } });
  console.log(`${path.relative(path.join(here, ".."), out).replace(/\\/g, "/")}: ${WIDTH} x ${height}px, ${Math.round(fs.statSync(out).size / 1024)} KB`);
  await page.close();
}
await browser.close();
