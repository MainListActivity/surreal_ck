// VER/VO 深探：保存办公室目标 → 引导流程 → 员工是否自动开岗
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/ver-vo/deep-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 120)); });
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
await page.locator('nav button:has-text("办公室"), aside button:has-text("办公室"), a:has-text("办公室")').first().click();
await page.waitForTimeout(4_000);
// 目标输入
const goalInput = page.locator('[data-testid="office-onboarding"] input').first();
if ((await goalInput.count()) === 0) { log("no-goal-input"); console.log("OUT:", OUT); await browser.close(); process.exit(2); }
await goalInput.fill("QA 验收：破产案件债权审查与债权人会议筹备");
await page.locator('button:has-text("保存目标")').first().click();
await page.waitForTimeout(4_000);
await page.screenshot({ path: `${OUT}/b0-after-save.png` });
log("after-save:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 320));
// 观察 60s 引导/员工开岗进展
for (let i = 0; i < 6; i++) {
  await page.waitForTimeout(10_000);
  const t = await page.evaluate(() => document.body.innerText);
  if (/项目经理|开岗|员工/.test(t) && !/还没有虚拟员工/.test(t)) {
    log("employee-visible!", t.replace(/\s+/g, " ").slice(0, 260));
    break;
  }
  if (i === 5) log("no-employee-yet:", t.replace(/\s+/g, " ").slice(0, 240));
}
await page.screenshot({ path: `${OUT}/b1-final.png` });
console.log("OUT:", OUT);
await browser.close();
