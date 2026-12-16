import { chromium } from "playwright";
import fs from "node:fs";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const all = await ctx.cookies();
for (const c of all.filter((x) => x.name.includes("meeting-roster"))) {
  console.log("found:", c.name.slice(0, 60));
  fs.writeFileSync("/tmp/r096-cookie-" + c.name.slice(-12), JSON.stringify({ name: c.name, value: c.value }));
}
await b.close();
