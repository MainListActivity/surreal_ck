import { chromium } from "playwright";
import { execSync } from "node:child_process";
const link = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
await page.bringToFront();
execSync("xdotool mousemove 1105 690 click 1");
let ok = false;
for (let i = 0; i < 15; i++) {
  await page.waitForTimeout(1000);
  const n = await page.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0).catch(() => 0);
  if (n > 0) { ok = true; console.log("solved at", i); break; }
}
if (!ok) { console.log("no-solve"); process.exit(1); }
const inputs = page.locator("form input:not([type=hidden])");
await inputs.nth(0).fill("873557");
await inputs.nth(1).fill("9902");
await page.waitForTimeout(400);
await page.evaluate(() => {
  const btns = [...document.querySelectorAll("form button, button")].filter((x) => !/客服|Support/i.test(x.innerText));
  const target = btns.find((x) => /核验|参会|join|Verify/i.test(x.innerText)) ?? btns[0];
  target?.click();
});
await page.waitForTimeout(7000);
await page.screenshot({ path: "/home/ubuntu/qa-d45/submit-result.png" });
const text = await page.evaluate(() => document.body.innerText.slice(0, 350));
console.log("after:", text.replace(/\n/g, " | ").slice(0, 300));
const cookies = await ctx.cookies("https://l.maplayer.top");
console.log("roster-cookies:", cookies.filter((c) => c.name.includes("roster")).map((c) => c.name).join(","));
await b.close();
