import { chromium } from "playwright";
const link = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
for (const f of page.frames()) {
  const u = f.url();
  const html = u.includes("challenges") ? (await f.locator("body").innerHTML().catch(() => "ERR")).slice(0, 200) : "";
  console.log("frame:", f.name() || "(noname)", "|", u.slice(0, 100), "| body:", html.slice(0, 150));
}
// 真实鼠标点 widget 可视位置（截图里 checkbox 在表单内）
const widget = await page.evaluate(() => {
  const el = document.querySelector("cf-turnstile, [class*=turnstile], div[data-sitekey]") ?? [...document.querySelectorAll("div")].find((d) => d.shadowRoot);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height, tag: el.tagName };
});
console.log("widget-rect:", JSON.stringify(widget));
if (widget) {
  await page.mouse.click(widget.x + 35, widget.y + widget.h / 2);
  console.log("mouse-clicked at widget");
  await page.waitForTimeout(3000);
  for (const f of page.frames()) {
    if (f.url().includes("challenges")) {
      console.log("after-click frame:", f.url().slice(0, 110));
      const h = await f.locator("body").innerHTML().catch(() => "ERR");
      console.log("  body:", h.slice(0, 200));
    }
  }
}
await page.close(); await b.close();
