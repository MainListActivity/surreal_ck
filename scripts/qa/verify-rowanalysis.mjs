// 行分析提案流：工作簿行上下文 + AI 提问 → 提案卡 → 确认写回 → 重放 409
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/row-analysis/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 110)); });
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
for (;;) {
  let ok = false;
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
    if ((await input.count()) > 0) {
      await input.fill(process.env.QA_EMAIL);
      await frame.locator('input[type="password"]').first().fill(process.env.QA_PASSWORD);
      await frame.locator('button[type="submit"]').first().click();
      ok = true; break;
    }
  }
  if (ok) break;
  if (Date.now() > deadline) throw new Error("login timeout");
  await page.waitForTimeout(700);
}
await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
await page.waitForTimeout(4_000);
await page.goto("https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
// 选中行（点击行号/单元格建立行上下文）
const rowCell = page.locator(".rgCell", { hasText: "主机行一" }).first();
await rowCell.click();
await page.waitForTimeout(1_000);
// 打开 AI 抽屉
await page.locator("button.ai-launcher").first().click();
await page.waitForTimeout(2_500);
const composer = page.locator("form.composer textarea").first();
await composer.waitFor({ state: "visible", timeout: 10_000 });
await composer.fill("分析当前选中这一行，给出字段补全建议。");
await page.screenshot({ path: `${OUT}/d0-composed.png` });
await composer.press("Enter");
log("row-analysis-prompt-sent");
// 等提案卡或回复（AI run 30-90s）
let proposalSeen = false;
for (let i = 0; i < 40; i++) {
  await page.waitForTimeout(5_000);
  const t = await page.evaluate(() => document.body.innerText);
  if (/提案|建议写回|确认写回|字段补全/.test(t)) {
    proposalSeen = true;
    log("proposal-or-suggestion-visible at", i * 5, "s");
    break;
  }
  if (/生成失败|重连失败/.test(t)) { log("run-failed"); break; }
  if (i % 6 === 5) log("waiting-ai...", i * 5, "s | tail:", t.replace(/\s+/g, " ").slice(-120));
}
await page.screenshot({ path: `${OUT}/d1-result.png` });
const finalText = await page.evaluate(() => document.body.innerText);
fs.writeFileSync(`${OUT}/final.txt`, finalText);
log("proposal-seen:", proposalSeen);
// 截关键片段
const excerpt = finalText.match(/.{0,60}(提案|建议|补全|行分析)[\s\S]{0,300}/)?.[0] ?? finalText.slice(-400);
log("excerpt:", excerpt.replace(/\s+/g, " ").slice(0, 350));
console.log("OUT:", OUT);
await browser.close();
