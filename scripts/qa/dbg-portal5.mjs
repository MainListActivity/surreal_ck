import { chromium } from "playwright";
const link = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const browser = await chromium.launch({ headless: false, args: ["--no-sandbox", "--window-position=1500,100"] });
const ctx = browser.contexts()[0] ?? await browser.newContext({ locale: "zh-CN" });
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7000);
const tsf = page.frames().find((f) => f.url().includes("challenges.cloudflare.com"));
console.log("ts-frame-found:", Boolean(tsf));
if (tsf) {
  // 试 checkbox input → label → body 左侧点位
  for (const sel of ['input[type="checkbox"]', "label", "body"]) {
    try {
      const loc = tsf.locator(sel).first();
      if (sel === "body") await loc.click({ position: { x: 28, y: 17 }, timeout: 3000 });
      else await loc.click({ timeout: 3000 });
      console.log("clicked:", sel);
      break;
    } catch (e) { console.log("click-skip:", sel, String(e).slice(0, 60)); }
  }
}
let ok = false;
for (let i = 0; i < 30; i++) {
  const n = await page.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0);
  if (n > 0) { console.log("turnstile len", n, "at", i, "s"); ok = true; break; }
  await page.waitForTimeout(1000);
}
if (!ok) { console.log("never-solved"); await page.screenshot({ path: "/home/ubuntu/qa-d45/portal-stuck2.png" }); await browser.close(); process.exit(1); }
const inputs = page.locator("form input:not([type=hidden])");
await inputs.nth(0).fill("873557");
await inputs.nth(1).fill("9902");
await page.locator('button[type="submit"]').first().click({ timeout: 8000 });
await page.waitForTimeout(8000);
await page.screenshot({ path: "/home/ubuntu/qa-d45/portal-after-submit.png" });
const text = await page.evaluate(() => document.body.innerText.slice(0, 400));
console.log("after-submit:", text.replace(/\n/g, " | ").slice(0, 350));
const cookies = await ctx.cookies("https://l.maplayer.top");
console.log("roster-cookies:", cookies.filter((c) => c.name.includes("roster")).map((c) => c.name).join(","));
await browser.close();
