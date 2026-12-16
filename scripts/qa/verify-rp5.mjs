// 收尾：工作区切换面板 + FieldsModal Escape
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-verify/v5-${Date.now()}`;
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
await page.waitForTimeout(5_000);
// home 页 —— 顶部工作区名触发器（侧栏顶部）
await page.screenshot({ path: `${OUT}/30-home.png` });
// 枚举侧栏按钮
const candidates = await page.evaluate(() => {
  const btns = [...document.querySelectorAll("aside button, nav button, .sidebar-userbar button, header button")];
  return btns.slice(0, 12).map((b) => ({ t: (b.textContent ?? "").trim().slice(0, 30), aria: b.getAttribute("aria-label") }));
});
log("sidebar-buttons:", JSON.stringify(candidates));
// 工作区切换：D45 票据指 SideNav 面板 —— 点击含工作区名的按钮
const sw = page.locator('aside button:has-text("QA D45"), nav button:has-text("QA D45")').first();
if ((await sw.count()) > 0) {
  await sw.click();
  await page.waitForTimeout(1_500);
  await page.screenshot({ path: `${OUT}/31-switcher.png` });
  const t = await page.evaluate(() => document.body.innerText);
  log("switcher-open:", t.includes("新建工作区") ? "PASS(panel)" : "WARN", "| workspaces-listed:", (t.match(/QA D45/g) ?? []).length);
} else {
  log("no workspace button in aside/nav — 试顶部用户条");
  const ub = page.locator('.sidebar-userbar button, [class*="userbar"] button').first();
  if ((await ub.count()) > 0) {
    await ub.click();
    await page.waitForTimeout(1_200);
    await page.screenshot({ path: `${OUT}/31b-userbar.png` });
  }
}
// FieldsModal Escape 补测
await page.goto("https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
await page.locator('button:has-text("字段管理")').first().click();
await page.waitForTimeout(1_200);
const panelOpen = await page.evaluate(() => document.body.innerText.includes("添加字段"));
await page.keyboard.press("Escape");
await page.waitForTimeout(700);
const panelAfter = await page.evaluate(() => document.body.innerText.includes("添加字段"));
log("fields-escape-close:", panelOpen && !panelAfter ? "PASS" : `WARN(open=${panelOpen},after=${panelAfter})`);
console.log("OUT:", OUT);
await browser.close();
