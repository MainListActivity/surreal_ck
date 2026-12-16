// 行分析提案流 v2：等 .row-patch-card → 确认写入 → 重放 409 观测
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/row-analysis/v3-${Date.now()}`;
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
const rowCell = page.locator(".rgCell", { hasText: "主机行一" }).first();
await rowCell.click();
await page.waitForTimeout(1_000);
await page.locator("button.ai-launcher").first().click();
await page.waitForTimeout(2_500);
const composer = page.locator("form.composer textarea").first();
await composer.waitFor({ state: "visible", timeout: 10_000 });
await composer.fill("请分析工作表 1 中名称为「主机行一」的这一行记录，给出各字段的补全建议。");
await composer.press("Enter");
log("sent");
// 等 row-patch-card（最多 150s）
let cardSeen = false;
for (let i = 0; i < 30; i++) {
  await page.waitForTimeout(5_000);
  const cardCount = await page.locator(".row-patch-card").count();
  if (cardCount > 0) { cardSeen = true; log("row-patch-card-visible at", (i + 1) * 5, "s"); break; }
  const t = await page.evaluate(() => document.body.innerText);
  if (/生成失败|重连失败|额度不足/.test(t)) { log("run-failed:", t.match(/.{0,60}(生成失败|重连失败|额度不足).{0,60}/)?.[0]); break; }
  if (i % 6 === 5) log("waiting...", (i + 1) * 5, "s");
}
await page.screenshot({ path: `${OUT}/f1-card.png` });
if (!cardSeen) {
  const t = await page.evaluate(() => document.body.innerText);
  fs.writeFileSync(`${OUT}/final.txt`, t);
  log("no-card. tail:", t.replace(/\s+/g, " ").slice(-260));
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(3);
}
// 提案内容
const cardText = await page.locator(".row-patch-card").first().textContent();
log("card-content:", (cardText ?? "").replace(/\s+/g, " ").slice(0, 280));
// 确认写入
const confirmBtn = page.locator('.row-patch-card button:has-text("确认写入")').first();
if ((await confirmBtn.count()) === 0) { log("no-confirm-btn"); console.log("OUT:", OUT); await browser.close(); process.exit(4); }
await confirmBtn.click();
log("confirm-clicked");
await page.waitForTimeout(6_000);
await page.screenshot({ path: `${OUT}/f2-after-confirm.png` });
const afterText = await page.evaluate(() => document.body.innerText);
// 重放：再点一次（若按钮还在）—— 应 409/已写入提示
const confirmAgain = page.locator('.row-patch-card button:has-text("确认写入"), .row-patch-card button:has-text("已写入")').first();
if ((await confirmAgain.count()) > 0 && await confirmAgain.isEnabled().catch(() => false)) {
  await confirmAgain.click();
  await page.waitForTimeout(4_000);
  await page.screenshot({ path: `${OUT}/f3-replay.png` });
  const replayText = await page.locator(".row-patch-card").first().textContent().catch(() => "");
  log("replay-result:", (replayText ?? "").replace(/\s+/g, " ").slice(0, 200));
  log(/已写入|已变化|409|冲突|过期/.test(replayText ?? "") ? "PASS-replay-guard" : "WARN-replay-unclear");
} else {
  const cardNow = await page.locator(".row-patch-card").first().textContent().catch(() => "");
  log("post-confirm-card:", (cardNow ?? "").replace(/\s+/g, " ").slice(0, 200));
}
fs.writeFileSync(`${OUT}/final.txt`, await page.evaluate(() => document.body.innerText));
console.log("OUT:", OUT);
await browser.close();
