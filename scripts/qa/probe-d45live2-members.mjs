// qa-d45-live2 成员列表读回：purge 后应只剩 owner 一人
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = "/home/ubuntu/qa-d45/purge-prod/d45live2-members";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN" });
const page = await ctx.newPage();
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 60_000;
let filled = false;
while (!filled && Date.now() < deadline) {
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"], input[name="username"]').first();
    if ((await input.count()) > 0) {
      await input.fill("qa-d45-owner@qa.maplayer.top");
      await frame.locator('input[type="password"]').first().fill(fs.readFileSync("/home/ubuntu/qa-d45/owner-password", "utf8").trim());
      await frame.locator('button[type="submit"]').first().click();
      filled = true;
      break;
    }
  }
  if (!filled) await page.waitForTimeout(700);
}
await page.waitForURL((url) => url.hostname === "l.maplayer.top" && !url.pathname.includes("callback"), { timeout: 60_000 }).catch(() => {});
await page.waitForTimeout(9000);
// 进工作区设置看成员
await page.goto("https://l.maplayer.top/w/qa-d45-live2/settings", { waitUntil: "domcontentloaded" }).catch(() => {});
await page.waitForTimeout(9000);
await page.screenshot({ path: `${OUT}/settings.png`, fullPage: true });
console.log("url:", page.url());
console.log("body:", (await page.evaluate(() => document.body.innerText.slice(0, 2500))).replace(/\n+/g, " | ").slice(0, 1500));
await browser.close();
