// 被禁主体登录尝试：抓 IdP 端拒绝证据
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = "/home/ubuntu/qa-d45/purge-prod/loginfail";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 60_000;
let filled = false;
while (!filled && Date.now() < deadline) {
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"], input[name="username"]').first();
    if ((await input.count()) > 0) {
      await input.fill("qa-purgerd1@qa.maplayer.top");
      await frame.locator('input[type="password"]').first().fill(fs.readFileSync("/home/ubuntu/qa-d45/purge-prod/purgerd1-password", "utf8"));
      await frame.locator('button[type="submit"]').first().click();
      filled = true;
      break;
    }
  }
  if (!filled) await page.waitForTimeout(700);
}
await page.waitForTimeout(9000);
await page.screenshot({ path: `${OUT}/login-attempt.png`, fullPage: true });
console.log("url:", page.url());
console.log("body:", (await page.evaluate(() => document.body.innerText.slice(0, 700))).replace(/\n+/g, " | "));
await browser.close();
