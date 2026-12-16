// claims 第二步：映射确认 → 导入 → 名册行核验 → 账面导入
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/claims/run2-${Date.now()}`;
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
await page.locator('button:has-text("导入名册")').first().click();
await page.waitForTimeout(2_000);
const fileInput = page.locator('input[type="file"]').first();
await fileInput.setInputFiles("/home/ubuntu/qa-d45/claims-fixture.xlsx");
await page.waitForTimeout(3_500);
// 滚到映射区
await page.locator('text=列映射确认').first().scrollIntoViewIfNeeded().catch(() => {});
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/72-mapping.png`, fullPage: false });
// 读取映射表内容
const mappingText = await page.evaluate(() => {
  const rows = [...document.querySelectorAll("select")].map((s) => ({
    val: s.value,
    text: s.selectedOptions[0]?.textContent?.trim(),
  }));
  return JSON.stringify(rows);
});
log("mapping-selects:", mappingText);
// 确认导入按钮
const confirmBtn = page.locator('button:has-text("确认映射并导入")').first();
if ((await confirmBtn.count()) === 0) {
  log("no-confirm-btn");
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(2);
}
await confirmBtn.click();
log("import-confirmed");
await page.waitForTimeout(6_000);
await page.screenshot({ path: `${OUT}/73-after-import.png` });
const afterText = await page.evaluate(() => document.body.innerText);
const summary = afterText.match(/成功导入[^\n。]*|拒绝[^\n。]*/g);
log("import-summary:", JSON.stringify(summary));
log("body-slice:", afterText.replace(/\s+/g, " ").slice(0, 300));
console.log("OUT:", OUT);
await browser.close();
