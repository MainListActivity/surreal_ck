// VER/VO 深探续：跳过导入 → 开岗 → 员工出现 → pause/resume 生命周期
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/ver-vo/deep3-${Date.now()}`;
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
// 跳过导入
const skipBtn = page.locator('button:has-text("跳过导入")').first();
if ((await skipBtn.count()) > 0) {
  await skipBtn.click();
  await page.waitForTimeout(3_000);
  await page.screenshot({ path: `${OUT}/c0-step3.png` });
  log("step3:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 300));
} else log("no-skip-btn — 可能已在后续步骤");
// 开岗/启动按钮
for (const label of ["开岗", "启动", "完成引导", "开始工作", "创建员工", "确认"]) {
  const btn = page.locator(`button:has-text("${label}")`).first();
  if ((await btn.count()) > 0) {
    log("clicking:", label);
    await btn.click();
    await page.waitForTimeout(3_500);
    break;
  }
}
await page.screenshot({ path: `${OUT}/c1-after-launch.png` });
log("after-launch:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 320));
// 等员工开岗（ provisioning 可能 1-3 分钟）
for (let i = 0; i < 12; i++) {
  await page.waitForTimeout(12_000);
  const t = await page.evaluate(() => document.body.innerText);
  if (!/还没有虚拟员工/.test(t) && /项目经理|员工/.test(t)) {
    log("EMPLOYEE-UP:", t.replace(/\s+/g, " ").match(/.{0,80}项目经理.{0,120}/)?.[0] ?? t.slice(0, 200));
    await page.screenshot({ path: `${OUT}/c2-employee.png` });
    break;
  }
  if (i % 4 === 3) log("waiting-employee...", i);
  if (i === 11) log("no-employee-after-2.4min");
}
console.log("OUT:", OUT);
await browser.close();
