// 一次性 SQL 控制台查询：node sql-once.mjs "<SQL>"
import { chromium } from "playwright";
const SQL = process.argv[2];
if (!SQL) { console.error("usage: sql-once.mjs <sql>"); process.exit(1); }
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN" });
const page = await ctx.newPage();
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/admin-console", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
await page.locator("textarea").first().fill(SQL);
await page.locator('button:has-text("执行")').first().click();
await page.waitForTimeout(2_000);
const jsonTab = page.locator('button:has-text("JSON"), [role="tab"]:has-text("JSON")').first();
if ((await jsonTab.count()) > 0) await jsonTab.click();
await page.waitForTimeout(500);
const text = await page.evaluate(() => {
  const pre = document.querySelector("pre") || document.querySelector(".result-json, .json-output, code");
  return pre ? pre.textContent : document.body.innerText.slice(0, 3000);
});
console.log(text);
await browser.close();
