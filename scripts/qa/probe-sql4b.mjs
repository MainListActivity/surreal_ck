// SQL 控制台通用查询器：qa-d45-live2 admin-console 执行给定 SQL 输出 JSON
import { chromium } from "playwright";
import fs from "node:fs";
const SQL = process.argv[2];
if (!SQL) { console.error("usage: probe-sql4.mjs <sql>"); process.exit(1); }
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext()).newPage();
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
await page.waitForTimeout(4_000);
await page.locator("textarea").first().fill(SQL);
await page.locator('button:has-text("执行")').first().click();
await page.waitForTimeout(4_000);
const jsonTab = page.locator('button:has-text("JSON"), [role="tab"]:has-text("JSON")').first();
if ((await jsonTab.count()) > 0) { await jsonTab.click(); await page.waitForTimeout(1_000); }
const text = await page.evaluate(() => document.body.innerText);
console.log(text.slice(0, 3000));
await browser.close();
