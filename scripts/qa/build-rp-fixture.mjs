// RecordPicker 夹具搭建：qa-d45-live2 建空白工作簿 → 双 sheet → 引用列 → 数据
// 分阶段执行，每阶段截图。阶段参数：stage=create|inspect
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-fixture/${Date.now()}`;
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
await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
await page.waitForTimeout(5_000);
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);

// 创建空白工作簿
const blankBtn = page.locator('button:has-text("空白工作簿"), [role="button"]:has-text("空白工作簿")').first();
if ((await blankBtn.count()) > 0) {
  await blankBtn.click();
  console.log("blank-clicked");
} else {
  console.log("blank-btn-missing, body:", (await page.locator("body").textContent()).replace(/\s+/g, " ").slice(0, 300));
}
await page.waitForTimeout(5_000);
console.log("url:", page.url());
await page.screenshot({ path: `${OUT}/01-workbook.png` });
fs.writeFileSync(`${OUT}/body.txt`, await page.evaluate(() => document.body.innerText));
console.log((await page.locator("body").textContent()).replace(/\s+/g, " ").slice(0, 400));
console.log("OUT:", OUT);
await browser.close();
