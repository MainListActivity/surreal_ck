import { chromium } from "playwright";
const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const owner = { email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD };
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
await page.goto(`${BASE}/auth/login`, { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
for (;;) {
  let filled = false;
  for (const frame of page.frames()) {
    const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
    if ((await input.count()) > 0) {
      await input.fill(owner.email);
      await frame.locator('input[type="password"]').first().fill(owner.password);
      await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("继续")').first().click();
      filled = true; break;
    }
  }
  if (filled) break;
  if (Date.now() > deadline) throw new Error("登录超时");
  await page.waitForTimeout(800);
}
await page.waitForURL((url) => url.hostname === "l.maplayer.top", { timeout: 60_000 });
await page.goto(`${BASE}/w/${encodeURIComponent(SLUG)}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const rows = await db.query("SELECT state.members AS members, state.version AS version, state.ended AS ended, state.media AS media FROM meeting_v2_room WHERE state.members != [] LIMIT 3;");
console.log(JSON.stringify(rows, null, 1).slice(0, 2500));
await db.close().catch(() => undefined);
await browser.close();
