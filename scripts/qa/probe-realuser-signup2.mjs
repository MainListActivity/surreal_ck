// 完整填写注册表单：gmail 别名 + 密码，观察真实用户注册是否被接受
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = "/home/ubuntu/qa-d45/purge-prod/signup-probe";
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
const responses = [];
page.on("response", (r) => {
  if (r.request().method() === "POST" && /auth\.maplayer|o\.maplayer/.test(r.url()) && !/rum/.test(r.url()))
    responses.push(`${r.status()} ${r.url().slice(0, 110)}`);
});
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(9000);
const reg = page.locator('a:has-text("注册"), button:has-text("注册")').first();
await reg.click();
await page.waitForTimeout(4000);
const emailInput = page.locator('input[type="email"], input[name="email"]').first();
await emailInput.fill("yyx6953119+realuserprobe1@gmail.com");
const pws = page.locator('input[type="password"]');
const n = await pws.count();
console.log("password fields:", n);
const PW = "RealProbe-2026x!Kp9";
for (let i = 0; i < n; i++) await pws.nth(i).fill(PW);
await page.locator('button:has-text("创建账号"), button[type="submit"]').first().click();
await page.waitForTimeout(9000);
console.log("after-submit:", page.url().slice(0, 110));
console.log("body:", (await page.evaluate(() => document.body.innerText.slice(0, 900))).replace(/\n+/g, " | ").slice(0, 600));
await page.screenshot({ path: `${OUT}/step4-result.png`, fullPage: true });
console.log("POST responses:", responses.join(" ;; ") || "(none)");
await browser.close();
