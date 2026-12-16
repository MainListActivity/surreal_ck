import { chromium } from "playwright";
const link = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
await page.bringToFront();
console.log("PAGE_READY - 等真实鼠标点击");
// 等 token 出现（真实点击后应解决），最多 60s
for (let i = 0; i < 60; i++) {
  const t = await page.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0).catch(() => 0);
  if (t > 0) { console.log("SOLVED len", t, "at", i); break; }
  await page.waitForTimeout(1000);
}
await page.close(); await b.close();
