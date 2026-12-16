import { chromium } from "playwright";
const port = process.argv[2] ?? "9333";
const b = await chromium.connectOverCDP(`http://localhost:${port}`);
for (const c of b.contexts()) for (const p of c.pages()) {
  console.log("page:", p.url().slice(0, 60));
  if (!p.url().includes("meeting")) continue;
  const info = await p.evaluate(() => ({
    iframes: [...document.querySelectorAll("iframe")].map((f) => {
      const r = f.getBoundingClientRect();
      return { src: (f.src ?? "").slice(0, 60), x: r.x, y: r.y, w: r.width, h: r.height };
    }),
    inputs: [...document.querySelectorAll("input")].map((i) => i.type),
    buttons: [...document.querySelectorAll("button")].map((bt) => (bt.textContent ?? "").trim().slice(0, 30)),
    bodySnippet: document.body.innerText.slice(0, 200),
  })).catch((e) => ({ err: String(e).slice(0, 100) }));
  console.log(JSON.stringify(info, null, 1).slice(0, 1200));
}
await b.close();
