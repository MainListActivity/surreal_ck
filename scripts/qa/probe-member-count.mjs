import { chromium } from "playwright";
import fs from "node:fs";
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 60_000;
let filled = false;
while (!filled && Date.now() < deadline) {
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"]').first();
    if ((await input.count()) > 0) {
      await input.fill("qa-d45-owner@qa.maplayer.top");
      await frame.locator('input[type="password"]').first().fill(fs.readFileSync("/home/ubuntu/qa-d45/owner-password", "utf8").trim());
      await frame.locator('button[type="submit"]').first().click();
      filled = true; break;
    }
  }
  if (!filled) await page.waitForTimeout(700);
}
await page.waitForTimeout(9000);
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(9000);
const text = await page.evaluate(() => document.body.innerText);
const m = text.match(/(\d+)\s*位成员/);
console.log("成员计数:", m ? m[0] : "未找到", "| 工作簿行存在:", text.includes("工作簿"));
await page.screenshot({ path: "/home/ubuntu/qa-d45/purge-prod/d45live2-home.png", fullPage: true });
await browser.close();
