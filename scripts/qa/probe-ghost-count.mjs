// 幽灵行生产验证：激活 ghost 账号 → 登录进 qa-d45-live2 → 抓成员计数
// 用法：QA_EMAIL/QA_PASSWORD 环境变量；OUT_DIR 证据目录；打印计数原文
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/purge-prod/ghost-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
const email = process.env.QA_EMAIL, password = process.env.QA_PASSWORD;
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
let filled = false;
while (!filled && Date.now() < deadline) {
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
    if ((await input.count()) > 0) {
      await input.fill(email);
      await frame.locator('input[type="password"]').first().fill(password);
      await frame.locator('button[type="submit"]').first().click();
      filled = true; break;
    }
  }
  if (!filled) await page.waitForTimeout(700);
}
await page.waitForURL((url) => url.hostname === "l.maplayer.top", { timeout: 60_000 });
console.log("login-ok");
await page.waitForTimeout(8000);
// 进 qa-d45-live2 让 user 行落库
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(10_000);
const text = await page.evaluate(() => document.body.innerText);
const m = text.match(/(\d+)\s*位成员/);
console.log("member-count:", m ? m[1] : "未找到");
await page.screenshot({ path: `${OUT}/home.png`, fullPage: true });
fs.writeFileSync(`${OUT}/count.txt`, `${new Date().toISOString()} ${email} count=${m ? m[1] : "?"}\n`);
await browser.close();
