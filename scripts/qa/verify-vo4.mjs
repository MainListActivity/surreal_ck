// VER/VO 生命周期：暂停 → 复岗（幂等观察）→ 状态回读
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/ver-vo/lifecycle-${Date.now()}`;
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
await page.waitForTimeout(5_000);
const state0 = await page.evaluate(() => document.body.innerText.match(/项目经理[\s\S]{0,120}/)?.[0] ?? "");
log("state-before:", state0.replace(/\s+/g, " ").slice(0, 140));
// 暂停
const pauseBtn = page.locator('button:has-text("暂停")').first();
if ((await pauseBtn.count()) === 0) { log("no-pause-btn"); console.log("OUT:", OUT); await browser.close(); process.exit(2); }
await pauseBtn.click();
await page.waitForTimeout(3_500);
// 可能有确认框
const confirmBtn = page.locator('[role="dialog"] button:has-text("确认"), [role="alertdialog"] button:has-text("确认"), button:has-text("确定")').first();
if ((await confirmBtn.count()) > 0) { await confirmBtn.click(); await page.waitForTimeout(3_000); }
await page.screenshot({ path: `${OUT}/e0-paused.png` });
const statePaused = await page.evaluate(() => document.body.innerText.match(/项目经理[\s\S]{0,140}/)?.[0] ?? "");
log("state-after-pause:", statePaused.replace(/\s+/g, " ").slice(0, 160));
log(/已暂停|暂停中|paused/i.test(statePaused) ? "PASS-pause" : "WARN-pause-unclear");
// 复岗/恢复
const resumeBtn = page.locator('button:has-text("恢复"), button:has-text("复岗"), button:has-text("继续")').first();
if ((await resumeBtn.count()) > 0) {
  await resumeBtn.click();
  await page.waitForTimeout(3_500);
  const confirm2 = page.locator('[role="dialog"] button:has-text("确认"), [role="alertdialog"] button:has-text("确认"), button:has-text("确定")').first();
  if ((await confirm2.count()) > 0) { await confirm2.click(); await page.waitForTimeout(3_000); }
  await page.screenshot({ path: `${OUT}/e1-resumed.png` });
  const stateResumed = await page.evaluate(() => document.body.innerText.match(/项目经理[\s\S]{0,140}/)?.[0] ?? "");
  log("state-after-resume:", stateResumed.replace(/\s+/g, " ").slice(0, 160));
  log(/在岗/.test(stateResumed) ? "PASS-resume" : "WARN-resume-unclear");
} else log("no-resume-btn —— 查看动作区");
// member 侧核对：participant 不应见暂停/退休按钮 —— 已有前值，本脚本不重复
console.log("OUT:", OUT);
await browser.close();
