// #580 刷新持久性 + 排序/筛选/分享 modal 冒烟
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-verify/v3-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const WB = "https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a";
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
const consoleErrs = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrs.push(m.text().slice(0, 120)); });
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

// ① 刷新后徽章持久性（冷缓存 resolve）
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
await page.screenshot({ path: `${OUT}/10-reload.png` });
const badge = page.locator(".ref-cell .badge").first();
const badgeTxt = (await badge.count()) > 0 ? (await badge.textContent())?.trim() : null;
log("after-reload badge:", badgeTxt);
log(/测试客户甲/.test(badgeTxt ?? "") ? "PASS-1: reload badge displayKey" : (/^[a-z0-9_]+:/i.test(badgeTxt ?? "") ? "FAIL-1: bare id after reload" : "WARN-1: badge missing/unexpected"));

// ② 排序下拉
const sortBtn = page.locator('button:has-text("排序")').first();
await sortBtn.click();
await page.waitForTimeout(1_200);
await page.screenshot({ path: `${OUT}/11-sort.png` });
const sortPop = await page.locator('[role="menu"], [role="listbox"], [data-popover-content], .sort-panel, [class*="popover"]').count();
log("sort-dropdown-open:", sortPop > 0 ? "PASS-2-open" : "WARN-2");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// ③ 筛选下拉
const filterBtn = page.locator('button:has-text("筛选")').first();
await filterBtn.click();
await page.waitForTimeout(1_200);
await page.screenshot({ path: `${OUT}/12-filter.png` });
const filterVisible = await page.evaluate(() => document.body.innerText.includes("添加筛选") || document.body.innerText.includes("条件") || !!document.querySelector('[data-popover-content], [class*="popover"]'));
log("filter-dropdown:", filterVisible ? "PASS-3-open" : "WARN-3");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// ④ 分享 modal + 焦点陷阱 + Escape
const shareBtn = page.locator('button:has-text("分享")').first();
await shareBtn.click();
await page.waitForTimeout(1_500);
await page.screenshot({ path: `${OUT}/13-share.png` });
const dialog = page.locator('[role="dialog"]').first();
const dlgVisible = (await dialog.count()) > 0 && await dialog.isVisible();
log("share-modal-open:", dlgVisible ? "PASS-4-open" : "FAIL-4");
if (dlgVisible) {
  // 焦点陷阱测试：Tab 循环数次，焦点须留在 dialog 内
  let trapped = true;
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    await page.waitForTimeout(120);
    const inside = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      return dlg ? dlg.contains(document.activeElement) : false;
    });
    if (!inside) { trapped = false; break; }
  }
  log("focus-trap:", trapped ? "PASS-4-trap" : "FAIL-4-focus-escaped");
  await page.screenshot({ path: `${OUT}/14-share-focus.png` });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(800);
  const stillOpen = await page.evaluate(() => !!document.querySelector('[role="dialog"]'));
  log("escape-close:", !stillOpen ? "PASS-4-escape" : "FAIL-4-escape");
}
log("console-errors:", consoleErrs.length, consoleErrs.slice(0, 3).join(" | "));
console.log("OUT:", OUT);
await browser.close();
