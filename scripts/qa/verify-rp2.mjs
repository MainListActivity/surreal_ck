// #580 RecordPicker 生产验证 v2：双击引用格 → 搜索 → 选中 → 徽章 displayKey
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-verify/v2-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const WB = "https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a";
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 140)); });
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
log("grid-open");

// 找引用单元格：rgCell 列表。行 1 名称格后有客户格。枚举所有 rgCell 打印尺寸位置便于定位
const cells = page.locator(".rgCell");
const n = await cells.count();
log("rgCell count:", n);
// RevoGrid data cells: 尝试双击第 2 个数据列单元格（客户列）。行 1 的名称格有文本。
// 方案：用列头「客户」x 坐标 + 行 1 y 坐标计算点击点
const headerClient = page.locator(".rgHeaderCell, .rg-cell-header, revo-grid [class*='header']").first();
// 退化方案：直接坐标双击 —— 名称格中心向右一列
const nameCell = page.locator(".rgCell", { hasText: "主机行一" }).first();
if ((await nameCell.count()) === 0) { log("FATAL: host row cell not found"); process.exit(1); }
const box = await nameCell.boundingBox();
log("nameCell box:", JSON.stringify(box));
// 客户格在名称格右边紧邻一格：x 偏移为名称格宽度
const clickX = box.x + box.width + 40;
const clickY = box.y + box.height / 2;
await page.mouse.dblclick(clickX, clickY);
await page.waitForTimeout(2_000);
await page.screenshot({ path: `${OUT}/02-after-dblclick.png` });
// 检查 popover / picker 是否展开：bits-ui popover content / cmdk input
const popInput = page.locator("[cmdk-input], input[placeholder*='搜索'], input[placeholder*='Search'], .grid-reference-editor-host input").first();
const popCount = await popInput.count();
log("picker-input visible:", popCount > 0);
if (popCount === 0) {
  // 也许单击即可编辑 / 或编辑已挂载但 popover 未展开 —— 看 host
  const host = page.locator(".grid-reference-editor-host");
  log("editor-host count:", await host.count());
  const html = await page.evaluate(() => document.querySelector("[data-popover-content], [cmdk-root]")?.outerHTML?.slice(0, 400) ?? "none");
  log("popover-html:", html);
  await page.screenshot({ path: `${OUT}/02b-state.png` });
  console.log("OUT:", OUT);
  await browser.close();
  process.exit(2);
}
await popInput.fill("测试");
await page.waitForTimeout(1_800);
await page.screenshot({ path: `${OUT}/03-search.png` });
// 候选：cmdk-item
const items = page.locator(".record-picker-popover .candidate");
const cnt = await items.count();
log("candidates:", cnt);
for (let i = 0; i < cnt; i++) log("cand", i, (await items.nth(i).textContent())?.trim().slice(0, 40));
// 选 测试客户甲
const target = page.locator(".record-picker-popover .candidate", { hasText: "测试客户甲" }).first();
await target.click();
await page.waitForTimeout(2_000);
await page.screenshot({ path: `${OUT}/04-selected.png` });
// 验证徽章文本
await page.keyboard.press("Escape").catch(() => {});
await page.waitForTimeout(1_000);
await page.screenshot({ path: `${OUT}/05-badge.png` });
const badge = page.locator(".rgCell .badge, .ref-cell .badge").first();
const badgeCount = await badge.count();
log("badge count:", badgeCount);
if (badgeCount > 0) {
  const txt = (await badge.textContent())?.trim();
  log("badge-text:", txt);
  const bare = /^[a-z0-9_]+:.{4,}$/i.test(txt ?? "");
  log(bare ? "FAIL: badge is bare table:id" : (/测试客户甲/.test(txt ?? "") ? "PASS: badge shows displayKey" : "WARN: badge text unexpected"));
}
console.log("OUT:", OUT);
await browser.close();
