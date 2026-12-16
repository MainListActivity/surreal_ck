import { chromium } from "playwright";
const link = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
const tsf = page.frames().find((f) => f.url().includes("challenges.cloudflare.com"));
if (tsf) {
  const html = await tsf.locator("body").innerHTML().catch((e) => String(e).slice(0, 100));
  console.log("frame-body:", html.slice(0, 700));
  const inp = await tsf.locator("input").count();
  console.log("input-count:", inp);
}
await page.close(); await b.close();
