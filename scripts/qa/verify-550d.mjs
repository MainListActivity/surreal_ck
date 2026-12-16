// #550d：完整开通——填名/slug/勾选 → submit → 等工作区 → 二次开通验证单次消费
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/trial550/full-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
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
await page.waitForTimeout(5_000);
await page.locator('button:has-text("新建工作区")').first().click();
await page.waitForTimeout(3_000);
const dlg = page.locator('[role="dialog"]').first();
// 填名称/slug/勾选确认
await dlg.locator('input[type="text"]').nth(0).fill("QA Trial550 工作区");
await page.waitForTimeout(600);
const slugInput = dlg.locator('input[type="text"]').nth(1);
await slugInput.fill("");
await slugInput.pressSequentially("qa-trial550-ws1", { delay: 30 });
await dlg.locator('input[type="checkbox"]').check();
await page.waitForTimeout(800);
await page.screenshot({ path: `${OUT}/54-filled.png` });
const submitBtn = dlg.locator('button[type="submit"]');
log("submit-disabled:", await submitBtn.isDisabled());
await submitBtn.click();
log("submitted");
// 等工作区就绪（trial provisioning 可能 1-3 分钟）
let ready = false;
for (let i = 0; i < 60; i++) {
  await page.waitForTimeout(4_000);
  const url = page.url();
  const text = await page.evaluate(() => document.body.innerText);
  if (/\/w\/qa-trial550/.test(url)) { ready = true; log("workspace-entered:", url); break; }
  const errMatch = text.match(/(试用[^\n。]{0,60}失败|ineligible|不符合|已使用|已消费)/);
  if (errMatch) { log("ERROR-TEXT:", errMatch[0]); break; }
  if (i % 6 === 5) { log("provisioning...", text.replace(/\s+/g, " ").slice(0, 130)); await page.screenshot({ path: `${OUT}/55-provisioning.png` }); }
}
await page.waitForTimeout(5_000);
await page.screenshot({ path: `${OUT}/56-workspace.png` });
log("after-create-url:", page.url());
console.log("OUT:", OUT);
// 不关浏览器——第二阶段同脚本验证单次消费
if (ready || /\/w\//.test(page.url())) {
  // 退出到无工作区选择面：再试新建工作区——资格应已消费
  await page.goto("https://l.maplayer.top/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5_000);
  // 已有工作区时会直接进工作区。用切换面板或直接再开新建对话框：访问 switcher
  // 简单可靠：直接再调 pro-trial accounts 读回——通过页面内 fetch 带会话
  const apiRead = await page.evaluate(async () => {
    try {
      const r = await fetch("/api/pro-trial/accounts", { credentials: "include" });
      return { status: r.status, body: (await r.text()).slice(0, 500) };
    } catch (e) { return { error: String(e) }; }
  });
  log("pro-trial-accounts-readback:", JSON.stringify(apiRead).slice(0, 560));
  fs.writeFileSync(`${OUT}/readback.json`, JSON.stringify(apiRead, null, 2));
}
await browser.close();
