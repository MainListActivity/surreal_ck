// claims-vertical 第一步：名册导入闭环（qa-d45-live2 案件办理 → 导入名册）
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/claims/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 130)); });
page.on("pageerror", (e) => log("pageerror:", String(e).slice(0, 130)));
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
// 案件办理 → 导入名册
const importBtn = page.locator('button:has-text("导入名册")').first();
await importBtn.click();
await page.waitForTimeout(2_000);
await page.screenshot({ path: `${OUT}/70-import-dialog.png` });
// 文件 input
const fileInput = page.locator('input[type="file"]').first();
if ((await fileInput.count()) === 0) {
  log("no-file-input | body:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 250));
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(2);
}
await fileInput.setInputFiles("/home/ubuntu/qa-d45/claims-fixture.xlsx");
await page.waitForTimeout(3_500);
await page.screenshot({ path: `${OUT}/71-after-upload.png` });
log("after-upload:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 400));
console.log("OUT:", OUT);
await browser.close();
