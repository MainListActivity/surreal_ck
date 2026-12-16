// 用产品 SQL 控制台读 workspace user 表
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = process.env.OUT_DIR ?? "/home/ubuntu/qa-d45/ghost-prod/sqlconsole";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
let filled = false;
while (!filled && Date.now() < deadline) {
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
    if ((await input.count()) > 0) {
      await input.fill(process.env.QA_EMAIL);
      await frame.locator('input[type="password"]').first().fill(process.env.QA_PASSWORD);
      await frame.locator('button[type="submit"]').first().click();
      filled = true; break;
    }
  }
  if (!filled) await page.waitForTimeout(700);
}
await page.waitForURL((url) => url.hostname === "l.maplayer.top", { timeout: 60_000 });
await page.waitForTimeout(6000);
await page.goto("https://l.maplayer.top/w/qa-d45-live2/admin-console", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8000);
const ta = page.locator("textarea").first();
if ((await ta.count()) > 0) {
  await ta.fill("SELECT email, subject, kind, disabled_at FROM user;");
  await page.locator("button.primary-btn").first().click();
  await page.waitForTimeout(6000);
}
await page.screenshot({ path: `${OUT}/sql-page.png`, fullPage: true });
const text = await page.evaluate(() => document.body.innerText);
fs.writeFileSync(`${OUT}/sql-page.txt`, text);
console.log(text.slice(0, 1200));
await browser.close();
