import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const all = await ctx.cookies();
console.log("total-cookies:", all.length);
for (const c of all.filter((x) => x.name.includes("roster") || x.name.includes("meeting"))) {
  console.log(c.name.slice(0, 50), "| path:", c.path, "| domain:", c.domain, "| expires:", new Date(c.expires * 1000).toISOString());
}
// 顺便看债权人页现状
for (const p of ctx.pages()) {
  if (p.url().includes("roster")) console.log("page:", p.url().slice(0, 80));
}
await b.close();
