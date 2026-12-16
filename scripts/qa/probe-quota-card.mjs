// #534 配额面板内容授权卡片探测：node probe-quota-card.mjs <slug> <outprefix>
import { chromium } from "playwright";
const SLUG = process.argv[2] || "qa-d45-live2";
const OUT = process.argv[3] || "/home/ubuntu/qa-d45/quota-card";
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 1000 } });
const page = await ctx.newPage();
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
await page.goto(`https://l.maplayer.top/w/${SLUG}/admin`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
await page.waitForTimeout(6_000);
console.log("URL:", page.url());
console.log("FULLTEXT:", (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, " ").slice(0, 2500));
const text = await page.evaluate(() => document.body.innerText);
console.log("HAS-NONE-CARD:", text.includes("无有效内容授权"));
console.log("HAS-PENDING:", text.includes("授权范围内暂无可用内容"));
const idx = text.indexOf("内容");
console.log("SNIPPET:", text.replace(/\s+/g, " ").slice(Math.max(0, idx - 50), idx + 300));
await page.screenshot({ path: `${OUT}-zh.png`, fullPage: true });
console.log("shot-saved");
await browser.close();
