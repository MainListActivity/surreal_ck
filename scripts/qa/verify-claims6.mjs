// claims 第六步：单债权人「生成链接」→ 复制完整链接 → 匿名门户验证
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/claims/run6-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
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
await page.waitForTimeout(3_500);
await page.screenshot({ path: `${OUT}/78-tokens-panel.png` });
// 单个债权人 生成链接
const issueOne = page.locator('button:has-text("生成链接")').first();
if ((await issueOne.count()) === 0) {
  log("no-issue-one | text:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 320));
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(2);
}
await issueOne.click();
await page.waitForTimeout(4_000);
await page.screenshot({ path: `${OUT}/79-issued.png` });
// 复制完整链接 —— 链接文本可能在 input 或可复制区域
const linkText = await page.evaluate(() => {
  const inputs = [...document.querySelectorAll("input[readonly], input[value*='http']")].map((i) => i.value).filter(Boolean);
  if (inputs.length) return inputs[0];
  const m = document.body.innerText.match(/https?:\/\/[^\s「」"']+/);
  return m ? m[0] : null;
});
log("portal-link-captured:", linkText ? linkText.replace(/token=[^&]+|#.*$/, "***") : "none");
if (!linkText) {
  log("panel-text:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 350));
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(3);
}
fs.writeFileSync(`${OUT}/portal-url.txt`, linkText);
// 匿名访问
const anon = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
const ap = await anon.newPage();
await ap.goto(linkText, { waitUntil: "domcontentloaded" });
await ap.waitForTimeout(6_000);
await ap.screenshot({ path: `${OUT}/80-portal.png` });
const portalText = (await ap.evaluate(() => document.body.innerText)).replace(/\s+/g, " ");
log("portal-text:", portalText.slice(0, 280));
const validPortal = /申报|债权|填报|破产/.test(portalText) && !/无效|失效|不存在|invalid/i.test(portalText.slice(0, 200));
log(validPortal ? "PASS: 债权人门户有效 token 匿名可达" : "WARN: 门户状态待截图确认");
console.log("OUT:", OUT);
await browser.close();
