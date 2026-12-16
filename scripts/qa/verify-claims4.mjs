// claims 第四步：签发填报链接 → 提取门户 URL → 匿名访问债权人门户
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/claims/run4-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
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
await page.waitForTimeout(4_000);
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
// 步骤 3：签发填报链接
const issueBtn = page.locator('button:has-text("签发填报链接")').first();
if ((await issueBtn.count()) === 0) {
  log("no-issue-btn | body:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 260));
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(2);
}
await issueBtn.click();
await page.waitForTimeout(3_500);
await page.screenshot({ path: `${OUT}/76-issue-panel.png` });
log("issue-panel:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 380));
console.log("OUT:", OUT);
await browser.close();
