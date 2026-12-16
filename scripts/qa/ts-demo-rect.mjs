import { chromium } from "playwright";
import fs from "node:fs";
const b = await chromium.connectOverCDP("http://localhost:9444");
for (const c of b.contexts()) for (const p of c.pages()) {
  console.log("page:", p.url().slice(0, 70));
  if (!p.url().includes("turnstile")) continue;
  for (let i = 0; i < 10; i++) {
    const rect = await p.evaluate(() => {
      const ifr = document.querySelector("iframe");
      if (!ifr) return null;
      const r = ifr.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }).catch(() => null);
    if (rect && rect.w > 50) {
      console.log("rect:", JSON.stringify(rect));
      fs.writeFileSync("/home/ubuntu/qa-d45/bv-coords", JSON.stringify(rect));
      break;
    }
    await p.waitForTimeout(1_000);
  }
}
await b.close();
