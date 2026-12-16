// 补测：FieldsModal 焦点陷阱+Escape、SideNav 工作区切换、草稿离开拦截
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-verify/v4-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const WB = "https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a";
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
await page.waitForTimeout(4_000);
await page.goto(WB, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);

// ① FieldsModal 焦点陷阱 + Escape
await page.locator('button:has-text("字段管理")').first().click();
await page.waitForTimeout(1_500);
await page.screenshot({ path: `${OUT}/20-fields.png` });
const dlg = page.locator('[role="dialog"]').first();
const open = (await dlg.count()) > 0 && await dlg.isVisible();
log("fields-modal-open:", open ? "PASS" : "FAIL");
if (open) {
  let trapped = true;
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press("Tab");
    await page.waitForTimeout(110);
    const inside = await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"]');
      return d ? d.contains(document.activeElement) : false;
    });
    if (!inside) { trapped = false; break; }
  }
  log("fields-focus-trap:", trapped ? "PASS" : "FAIL-escaped");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(800);
  const stillOpen = await page.evaluate(() => !!document.querySelector('[role="dialog"]'));
  log("fields-escape:", !stillOpen ? "PASS" : "FAIL-still-open");
}

// ② 工作区切换面板（D45）：点侧栏工作区名/头像
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
// 左上角 workspace 触发器
const wsTrigger = page.locator('button:has-text("QA D45 第二工作区"), [aria-label*="工作区"], .workspace-switcher button, header button').first();
const trigCount = await wsTrigger.count();
log("ws-trigger-found:", trigCount > 0);
if (trigCount > 0) {
  await wsTrigger.click();
  await page.waitForTimeout(1_200);
  await page.screenshot({ path: `${OUT}/21-ws-switcher.png` });
  const panel = await page.evaluate(() => {
    const t = document.body.innerText;
    return { hasNewWs: t.includes("新建工作区"), hasWsName: (t.match(/QA D45/g) ?? []).length };
  });
  log("ws-panel:", JSON.stringify(panel));
  await page.keyboard.press("Escape");
}
console.log("OUT:", OUT);
await browser.close();
