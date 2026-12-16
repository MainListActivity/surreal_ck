// 服务端写频率计量：每 30s 直读 meeting_v2_room revision（每次心跳 CAS 写 revision+=1）。
// 输出 revision 增量/分钟——即该房全员总写请求速率，除以在线人数即每人每分钟。
import { chromium } from "playwright";
import fs from "node:fs";
const STATUS = "/home/ubuntu/qa-d45/bv-revwatch.txt";
const log = (...a) => {
  const line = [new Date().toISOString().slice(11, 19), ...a].join(" ");
  console.log(line);
  fs.appendFileSync(STATUS, line + "\n");
};
fs.writeFileSync(STATUS, "");
const room = fs.readFileSync("/home/ubuntu/qa-d45/bv-room.txt", "utf8").trim();
if (!room) { log("no-room"); process.exit(1); }
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext()).newPage();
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
let prev = null;
for (let i = 0; i < 40; i++) { // 最长 20 分钟
  try {
    const rows = await db.query("SELECT revision, state.members AS members FROM meeting_v2_room WHERE id = type::record('meeting_v2_room', $room) LIMIT 1;", { room });
    const row = rows?.[0]?.[0] ?? rows?.[0];
    if (row && typeof row.revision === "number") {
      const now = Date.now();
      if (prev) {
        const perMin = (row.revision - prev.revision) / ((now - prev.at) / 60_000);
        log(`rev=${row.revision} delta=${row.revision - prev.revision} rate=${perMin.toFixed(1)}/min members=${(row.members ?? []).length}`);
      } else log(`rev=${row.revision} baseline members=${(row.members ?? []).length}`);
      prev = { revision: row.revision, at: now };
    } else log("room-missing");
  } catch (e) { log("read-err", String(e).slice(0, 90)); }
  await new Promise((r) => setTimeout(r, 30_000));
}
await db.close().catch(() => undefined);
await browser.close();
log("revwatch-done");
