import { chromium } from "playwright";
import fs from "node:fs";
const OUT = process.env.OUT_DIR ?? "/home/ubuntu/qa-d45/ghost-prod/sqlconsole3";
fs.mkdirSync(OUT, { recursive: true });
const QUERY = process.env.SQL ?? "SELECT email, subject, kind, disabled_at FROM user;";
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
await page.waitForTimeout(9000);
const ta = page.locator("textarea").first();
await ta.fill(QUERY);
await page.getByRole("button", { name: "执行" }).first().click();
await page.waitForTimeout(6000);
// 切 JSON 视图读原文
const jsonTab = page.getByRole("button", { name: "JSON" }).first();
if ((await jsonTab.count()) > 0) { await jsonTab.click(); await page.waitForTimeout(2000); }
await page.screenshot({ path: `${OUT}/result.png`, fullPage: true });
const text = await page.evaluate(() => document.body.innerText);
fs.writeFileSync(`${OUT}/result.txt`, text);
console.log("---result---");
console.log(text.slice(-2200));
await browser.close();
