// #550c：完成试用开通 → 资格消费读回 → 二次开通被拒
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/trial550/consume-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 130)); });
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
await page.waitForTimeout(5_000);
await page.locator('button:has-text("新建工作区")').first().click();
await page.waitForTimeout(2_500);
// 对话框动作按钮：开始试用/确认开通
const actionBtns = await page.evaluate(() => {
  const dlg = document.querySelector('[role="dialog"], .modal, [class*="dialog"]') ?? document.body;
  return [...dlg.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim()).filter(Boolean);
});
log("dialog-buttons:", JSON.stringify(actionBtns));
const startBtn = page.locator('[role="dialog"] button:has-text("开始试用"), [role="dialog"] button:has-text("确认"), button:has-text("开始七日"), [role="dialog"] button[type="submit"]').last();
await page.screenshot({ path: `${OUT}/52-before-confirm.png` });
await startBtn.click().catch(async (e) => {
  log("startBtn click failed, trying fallback", String(e).slice(0, 80));
  await page.locator('button:has-text("开始试用")').last().click();
});
log("trial-start-clicked");
// 等待工作区创建（可能 30-60s）
for (let i = 0; i < 30; i++) {
  await page.waitForTimeout(3_000);
  const url = page.url();
  const text = await page.evaluate(() => document.body.innerText);
  if (/\/w\/[^/]+/.test(url) || text.includes("工作区已就绪") || text.includes("创建成功")) {
    log("workspace-ready url:", url);
    break;
  }
  if (i % 5 === 4) log("waiting... url:", url, "|", text.replace(/\s+/g, " ").slice(0, 120));
}
await page.waitForTimeout(4_000);
await page.screenshot({ path: `${OUT}/53-after-create.png` });
log("final-url:", page.url());
const bodyText = await page.evaluate(() => document.body.innerText);
log("body:", bodyText.replace(/\s+/g, " ").slice(0, 250));
console.log("OUT:", OUT);
await browser.close();
