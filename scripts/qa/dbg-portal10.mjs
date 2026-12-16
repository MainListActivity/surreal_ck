import { chromium } from "playwright";
const link = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
// 遍历 shadow roots 找 turnstile iframe 宿主
const found = await page.evaluate(() => {
  const out = [];
  const walk = (root, depth) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) {
        const fr = el.shadowRoot.querySelector("iframe");
        if (fr) { const r = el.getBoundingClientRect(); out.push({ tag: el.tagName, src: fr.src.slice(0, 80), x: r.x, y: r.y, w: r.width, h: r.height }); }
        walk(el.shadowRoot, depth + 1);
      }
    }
  };
  walk(document, 0);
  return out;
});
console.log("shadow-iframes:", JSON.stringify(found));
await page.close(); await b.close();
