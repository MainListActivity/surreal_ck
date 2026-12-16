// #580 RecordPicker 生产验证：引用单元格 → 搜索 → 选中 → 徽章 displayKey
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-verify/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const WB = "https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a";
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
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
await page.goto(WB, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
await page.screenshot({ path: `${OUT}/01-grid.png` });
const body = await page.evaluate(() => document.body.innerText);
log("grid-has-hostrow:", body.includes("主机行一"), "has-client-col:", body.includes("客户"));
console.log("OUT:", OUT);
// 保持浏览器不关，后续步骤在同脚本继续 —— 本步只勘察
await browser.close();
