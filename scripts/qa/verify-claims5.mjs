// claims 第五步：批量生成链接 CSV → 解析门户 URL → 匿名门户访问验证
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/claims/run5-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 130)); });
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
await page.locator('button:has-text("签发填报链接")').first().click();
await page.waitForTimeout(3_000);
// 批量生成并下载 CSV
const genBtn = page.locator('button:has-text("批量生成并下载"), button:has-text("批量生成")').first();
if ((await genBtn.count()) === 0) {
  log("no-gen-btn");
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(2);
}
const [download] = await Promise.all([
  page.waitForEvent("download", { timeout: 30_000 }),
  genBtn.click(),
]);
const csvPath = `${OUT}/links.csv`;
await download.saveAs(csvPath);
log("csv-downloaded:", download.suggestedFilename());
const csv = fs.readFileSync(csvPath, "utf8");
log("csv-head:", csv.slice(0, 260).replace(/\n/g, " | "));
// 提取门户 URL
const urls = [...csv.matchAll(/https?:\/\/[^\s,"]+/g)].map((m) => m[0]);
log("portal-urls-found:", urls.length);
if (urls.length === 0) { console.log("OUT:", OUT); await browser.close(); process.exit(3); }
const portalUrl = urls[0];
// 隐去 token 部分只记结构
log("portal-url-shape:", portalUrl.replace(/token=[^&]+|#.+$/, "token=***"));
// 匿名上下文访问门户
const anon = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
const ap = await anon.newPage();
await ap.goto(portalUrl, { waitUntil: "domcontentloaded" });
await ap.waitForTimeout(6_000);
await ap.screenshot({ path: `${OUT}/77-portal.png` });
const portalText = (await ap.evaluate(() => document.body.innerText)).replace(/\s+/g, " ");
log("portal-text:", portalText.slice(0, 300));
const validPortal = /申报|债权|填报/.test(portalText) && !/无效|失效|不存在|invalid/i.test(portalText.slice(0, 200));
log(validPortal ? "PASS: 债权人门户有效 token 匿名可达" : "FAIL/WARN: 门户未达");
console.log("OUT:", OUT);
await browser.close();
