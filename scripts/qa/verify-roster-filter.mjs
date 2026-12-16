// 名册过滤生产验证：qa-d45-live2 办公室页真人成员应只剩 2 人
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/roster-verify/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/office", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
await page.screenshot({ path: `${OUT}/office-full.png`, fullPage: false });
// 定位「真人成员」标题后的条目数与名字
const result = await page.evaluate(() => {
  const text = document.body.innerText;
  const heads = [...document.querySelectorAll("h4")];
  const human = heads.find((h) => h.textContent?.includes("真人成员"));
  if (!human) return { found: false, snippet: text.slice(0, 400) };
  const section = human.parentElement;
  const items = section ? [...section.querySelectorAll("li, .member-row, [class*=member]")].map((el) => el.textContent?.trim().slice(0, 60)) : [];
  // 抓段落全文做后备
  return { found: true, items, sectionText: section?.innerText?.slice(0, 500) };
});
console.log(JSON.stringify(result, null, 1).slice(0, 900));
console.log("OUTDIR:", OUT);
await browser.close();
