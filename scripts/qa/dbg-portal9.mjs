import { chromium } from "playwright";
const link = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
let solved = -1;
for (let i = 0; i < 100; i++) {
  const t = await page.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0).catch(() => 0);
  if (t > 0) { solved = i; console.log("token len", t, "at +", i, "s"); break; }
  if (i % 15 === 0) console.log("waiting", i, "s");
  await page.waitForTimeout(1000);
}
if (solved < 0) {
  await page.screenshot({ path: "/home/ubuntu/qa-d45/portal-100s.png" });
  console.log("never-solved-100s");
} else {
  const inputs = page.locator("form input:not([type=hidden])");
  await inputs.nth(0).fill("873557");
  await inputs.nth(1).fill("9902");
  const btn = page.locator('button[type="submit"]').first();
  console.log("disabled:", await btn.isDisabled().catch(() => "?"));
  await btn.click({ timeout: 6000 });
  await page.waitForTimeout(7000);
  await page.screenshot({ path: "/home/ubuntu/qa-d45/portal-after-submit.png" });
  const text = await page.evaluate(() => document.body.innerText.slice(0, 400));
  console.log("after-submit:", text.replace(/\n/g, " | ").slice(0, 350));
  const cookies = await ctx.cookies("https://l.maplayer.top");
  console.log("roster-cookies:", cookies.filter((c) => c.name.includes("roster")).map((c) => c.name).join(","));
}
await page.close(); await b.close();
