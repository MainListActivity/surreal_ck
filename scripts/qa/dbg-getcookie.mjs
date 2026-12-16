import { chromium } from "playwright";
import fs from "node:fs";
const b = await chromium.connectOverCDP("http://localhost:29229");
const ctx = b.contexts()[0];
const all = await ctx.cookies();
const c = all.find((x) => x.name.includes("meeting-roster"));
if (c) fs.writeFileSync("/tmp/r096-cookie", `${c.name}=${c.value}`);
console.log("cookie-saved:", c?.name.slice(0, 44));
await b.close();
