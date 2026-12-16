// 真实用户注册路径探测：从应用登录页拿真实 login_challenge → IdP → 注册入口 → 提交 gmail
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = "/home/ubuntu/qa-d45/purge-prod/signup-probe";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
const responses = [];
page.on("response", (r) => {
  const u = r.url();
  if (r.request().method() === "POST" && /auth\.maplayer|o\.maplayer/.test(u)) responses.push(`${r.status()} ${r.request().method()} ${u.slice(0, 110)}`);
});
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(9000);
console.log("landed:", page.url().slice(0, 100));
await page.screenshot({ path: `${OUT}/step1.png` });
const reg = page.locator('a:has-text("注册"), button:has-text("注册")').first();
if ((await reg.count()) > 0) {
  await reg.click();
  await page.waitForTimeout(5000);
  console.log("reg-page:", page.url().slice(0, 100));
  console.log("body:", (await page.evaluate(() => document.body.innerText.slice(0, 900))).replace(/\n+/g, " | ").slice(0, 600));
  await page.screenshot({ path: `${OUT}/step2-register-form.png` });
  // 填 gmail 别名提交，观察是否被接受
  const emailInput = page.locator('input[type="email"], input[name="email"], input[autocomplete="username"]').first();
  if ((await emailInput.count()) > 0) {
    await emailInput.fill("yyx6953119+realuserprobe1@gmail.com");
    await page.screenshot({ path: `${OUT}/step3-filled.png` });
    await page.locator('button[type="submit"], button:has-text("注册"), button:has-text("继续"), button:has-text("下一步")').first().click();
    await page.waitForTimeout(8000);
    console.log("after-submit:", page.url().slice(0, 100));
    console.log("body:", (await page.evaluate(() => document.body.innerText.slice(0, 900))).replace(/\n+/g, " | ").slice(0, 600));
    await page.screenshot({ path: `${OUT}/step4-result.png` });
  }
} else {
  console.log("无注册入口; body:", (await page.evaluate(() => document.body.innerText.slice(0, 600))).replace(/\n+/g, " | ").slice(0, 400));
}
console.log("POST responses:", responses.join(" ;; ") || "(none)");
await browser.close();
