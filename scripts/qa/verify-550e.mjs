// #550e：二次开通验证单次消费——已消费资格的用户再开新建工作区对话框应 notEligible
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/trial550/reconsume-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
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
await page.waitForTimeout(6_000);
log("landed:", page.url());
// 通过侧栏底部 userbar → 工作区切换面板 → 新建工作区
await page.locator(".sidebar-userbar").first().click();
await page.waitForTimeout(1_500);
const newWs = page.locator('button:has-text("新建工作区"), [role="menuitem"]:has-text("新建工作区"), a:has-text("新建工作区")').first();
if ((await newWs.count()) === 0) {
  log("no-newws-entry", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 200));
  await page.screenshot({ path: `${OUT}/60-noentry.png` });
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(2);
}
await newWs.click();
await page.waitForTimeout(3_500);
await page.screenshot({ path: `${OUT}/61-second-attempt.png` });
const dlgText = await page.evaluate(() => {
  const d = document.querySelector('[role="dialog"]');
  return d ? d.textContent : document.body.innerText;
});
log("dialog-text:", (dlgText ?? "").replace(/\s+/g, " ").slice(0, 300));
// 单次消费语义：不应再出现可提交的开通表单（名称输入+提交按钮）
const hasSubmit = await page.locator('[role="dialog"] button[type="submit"]:not([disabled])').count();
const hasNameInput = await page.locator('[role="dialog"] input[type="text"]').count();
const ineligibleHint = /资格|不符合|已使用|已消费|申请试用|notEligible/i.test(dlgText ?? "");
log("second-attempt: submitBtn=", hasSubmit, "nameInput=", hasNameInput, "ineligibleHint=", ineligibleHint);
log(hasSubmit === 0 && ineligibleHint ? "PASS: 单次消费——二次开通被拒且有资格文案" : (hasSubmit > 0 ? "FAIL: 二次仍可提交" : "WARN: 语义不明"));
console.log("OUT:", OUT);
await browser.close();
