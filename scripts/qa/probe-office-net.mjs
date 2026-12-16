import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
const reqs = [];
page.on("request", (r) => { if (!/\.(png|jpg|svg|css|woff2?|js)(\?|$)/.test(r.url())) reqs.push(`${r.method()} ${r.url()}`); });
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
for (;;) {
  let ok = false;
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
    if ((await input.count()) > 0) {
      await input.fill(process.env.QA_EMAIL);
      await frame.locator('input[type="password"]').first().fill(process.env.QA_PASSWORD);
      await frame.locator('button[type="submit"]').first().click();
      ok = true; break;
    }
  }
  if (ok) break;
  if (Date.now() > deadline) throw new Error("login timeout");
  await page.waitForTimeout(700);
}
await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
await page.waitForTimeout(4_000);
await page.goto("https://l.maplayer.top/w/qa-d45-live2/office", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(9_000);
await page.screenshot({ path: "/home/ubuntu/qa-d45/vo04-office-admin.png", fullPage: false });
const text = await page.evaluate(() => document.body.innerText);
console.log("ADMIN-ACTIONS:", ["暂停","恢复","退休","目标","设置","上岗","唤醒"].map(w => `${w}:${text.includes(w)}`).join(" "));
const api = reqs.filter((u) => u.includes("/api/"));
const wss = reqs.filter((u) => u.startsWith("wss") || u.includes("data.maplayer"));
console.log("API-CALLS:", JSON.stringify(api.slice(0, 20), null, 1));
console.log("office-proxy-calls:", JSON.stringify(api.filter((u) => u.includes("office") && !u.includes("ddl") && !u.includes("bootstrap"))));
console.log("wss-or-data:", JSON.stringify(wss.slice(0, 4)));
await browser.close();
