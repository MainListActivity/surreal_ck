// RecordPicker 夹具+验证一体：引用列 → 目标行 →  picker 搜索选中 → 徽章 displayKey
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-fixture/run-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const WB = "https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a";
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
const shot = (tag) => page.screenshot({ path: `${OUT}/${tag}.png` }).catch(() => {});
page.on("pageerror", (e) => log("pageerror:", String(e).slice(0, 120)));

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
await page.waitForTimeout(6_000);
log("workbook-open");

// —— 步骤 1：加两行目标记录到工作表1（名称列） ——
for (const name of ["测试客户甲", "测试客户乙"]) {
  const addRow = page.locator('button.grid-footer, button[aria-label="添加新记录"]').first();
  await addRow.waitFor({ state: "visible", timeout: 20_000 });
  await addRow.click();
  await page.waitForTimeout(1_500);
  await shot(`add-row-open-${name}`);
  // 表单或行内编辑：找名称输入
  const nameInput = page.locator('input[placeholder*="名称"], dialog input, [role="dialog"] input').first();
  if ((await nameInput.count()) > 0) {
    await nameInput.fill(name);
    const save = page.locator('button:has-text("保存"), button:has-text("创建"), button[type="submit"]').first();
    if ((await save.count()) > 0) await save.click();
    else await nameInput.press("Enter");
  } else {
    // 行内编辑：点新行第一个单元格
    const cell = page.locator('.rgCell, [data-testid*="cell"]').last();
    await cell.dblclick().catch(() => {});
    await page.keyboard.type(name);
    await page.keyboard.press("Enter");
  }
  await page.waitForTimeout(1_800);
  log("row-added", name);
}
await shot("02-rows");
console.log((await page.locator("body").textContent()).includes("测试客户甲") ? "rows-visible" : "rows-NOT-visible");
console.log("OUT:", OUT);
await browser.close();
