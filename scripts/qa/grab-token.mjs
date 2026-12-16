// 登录后从 sessionStorage 抓 access token 输出到文件（不落日志）
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = process.argv[2];
const EMAIL = process.env.QA_EMAIL, PW = process.env.QA_PASSWORD;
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
      await input.fill(EMAIL);
      await frame.locator('input[type="password"]').first().fill(PW);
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
const token = await page.evaluate(() => sessionStorage.getItem("oidc.access_token"));
if (!token) throw new Error("no token in sessionStorage");
fs.writeFileSync(OUT, token);
console.log("token-saved");
await browser.close();
