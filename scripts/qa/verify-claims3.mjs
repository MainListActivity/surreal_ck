// claims 第三步：账面导入 → 签发填报链接 →  creditor portal token 提取与访问
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/claims/run3-${Date.now()}`;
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
// —— 账面导入 ——
await page.locator('button:has-text("导入名册"), button:has-text("补充导入")').first().click();
await page.waitForTimeout(2_000);
await page.locator('button:has-text("导入账面")').first().click();
await page.waitForTimeout(1_000);
// 账面 file input 可能多个 input —— 取最后一个可见的
const fileInputs = page.locator('input[type="file"]');
const fiCount = await fileInputs.count();
log("file-inputs:", fiCount);
await fileInputs.nth(fiCount - 1).setInputFiles("/home/ubuntu/qa-d45/ledger-fixture.xlsx");
await page.waitForTimeout(3_500);
await page.locator('text=列映射确认').last().scrollIntoViewIfNeeded().catch(() => {});
const ledgerMapping = await page.evaluate(() => JSON.stringify([...document.querySelectorAll("select")].map((s) => s.selectedOptions[0]?.textContent?.trim()).slice(-6)));
log("ledger-mapping:", ledgerMapping);
await page.screenshot({ path: `${OUT}/74-ledger-mapping.png` });
const confirmBtns = page.locator('button:has-text("确认映射并导入")');
const cbCount = await confirmBtns.count();
log("confirm-btns:", cbCount);
await confirmBtns.nth(cbCount - 1).click();
await page.waitForTimeout(6_000);
const afterLedger = await page.evaluate(() => document.body.innerText);
log("ledger-summary:", JSON.stringify(afterLedger.match(/成功导入[^\n。]*/g)));
await page.screenshot({ path: `${OUT}/75-after-ledger.png` });
console.log("OUT:", OUT);
await browser.close();
