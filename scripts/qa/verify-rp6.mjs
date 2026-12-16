import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/rp-verify/v6-${Date.now()}`;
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
// 底部 userbar 即工作区触发器
const ub = page.locator(".sidebar-userbar").first();
if ((await ub.count()) > 0) {
  await ub.click({ timeout: 8_000 }).catch(async () => {
    // 退化：userbar 内 button
    await page.locator(".sidebar-userbar button, .sidebar-userbar [role='button']").first().click({ timeout: 5_000 });
  });
  await page.waitForTimeout(1_500);
  await page.screenshot({ path: `${OUT}/32-switcher.png` });
  const t = await page.evaluate(() => document.body.innerText);
  const hasPanel = t.includes("新建工作区") && (t.match(/QA D45/g) ?? []).length >= 2;
  log("switcher-panel:", hasPanel ? "PASS" : "WARN", "| menus:", JSON.stringify((t.match(/新建工作区|切换账号|退出登录/g) ?? [])));
} else log("no-userbar");
console.log("OUT:", OUT);
await browser.close();
