// 读 qa-d45-live2 工作区设置/成员列表，抓全部成员行原文
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = process.env.OUT_DIR ?? "/home/ubuntu/qa-d45/ghost-prod/memberlist";
fs.mkdirSync(OUT, { recursive: true });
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
// 成员列表通常在 工作区设置 → 成员
await page.goto("https://l.maplayer.top/w/qa-d45-live2/settings/members", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8000);
let text = await page.evaluate(() => document.body.innerText);
if (!text.includes("成员")) {
  await page.goto("https://l.maplayer.top/w/qa-d45-live2/settings", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(8000);
  text = await page.evaluate(() => document.body.innerText);
}
fs.writeFileSync(`${OUT}/members.txt`, text);
await page.screenshot({ path: `${OUT}/members.png`, fullPage: true });
console.log("---member-page-text---");
console.log(text.slice(0, 2500));
await browser.close();
