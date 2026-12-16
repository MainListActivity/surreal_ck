import { chromium } from "playwright";
const PASSWORD = "PurgeRd1-Verify-2026!";
import fs from "node:fs";
fs.writeFileSync("/home/ubuntu/qa-d45/purge-prod/purgerd1-password", PASSWORD, { mode: 0o600 });
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
await page.goto("https://o.maplayer.top/activate-account?token=4d7fe84f3e5f4ef186ed5ffde0b73cbe", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);
await page.screenshot({ path: "/home/ubuntu/qa-d45/purge-prod/activate-1.png" });
const inputs = await page.locator('input[type="password"]').count();
console.log("password inputs:", inputs, "url:", page.url());
console.log("body:", (await page.evaluate(() => document.body.innerText.slice(0, 600))));
if (inputs >= 1) {
  const pw = page.locator('input[type="password"]');
  await pw.first().fill(PASSWORD);
  if (inputs >= 2) await pw.nth(1).fill(PASSWORD);
  await page.locator('button[type="submit"], button:has-text("激活"), button:has-text("确认"), button:has-text("设置")').first().click();
  await page.waitForTimeout(5000);
  await page.screenshot({ path: "/home/ubuntu/qa-d45/purge-prod/activate-2.png" });
  console.log("after:", page.url(), (await page.evaluate(() => document.body.innerText.slice(0, 400))));
}
await browser.close();
