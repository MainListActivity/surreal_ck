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
const { Surreal } = await import("surrealdb");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
// 可读面探测：存证投影/会议记录相关表
const ev = await db.query("SELECT * FROM meeting_evidence_archive LIMIT 30;").catch((e) => [{ err: String(e).slice(0, 150) }]);
console.log("evidence-archive:", JSON.stringify(ev).slice(0, 3000));
const utt = await db.query("SELECT at, seq, text, speaker_id FROM meeting_utterance WHERE note = type::record('meeting_note', '3baf8ead-57a4-4941-971d-310eaec12da2') ORDER BY at;").catch((e) => [{ err: String(e).slice(0, 150) }]);
const rows = utt?.[0] ?? [];
console.log("utt-count:", Array.isArray(rows) ? rows.length : JSON.stringify(utt).slice(0, 300));
const utt2 = await db.query("SELECT at, created_at, seq FROM meeting_utterance WHERE note = type::record('meeting_note', '3baf8ead-57a4-4941-971d-310eaec12da2') ORDER BY seq DESC LIMIT 6;").catch((e) => [{ err: String(e).slice(0, 150) }]);
console.log("utt-tail-created:", JSON.stringify(utt2).slice(0, 900));
const utt3 = await db.query("SELECT at, created_at, seq FROM meeting_utterance WHERE note = type::record('meeting_note', '3baf8ead-57a4-4941-971d-310eaec12da2') ORDER BY seq ASC LIMIT 3;").catch((e) => [{ err: String(e).slice(0, 150) }]);
console.log("utt-head-created:", JSON.stringify(utt3).slice(0, 700));
if (Array.isArray(rows)) for (const r of rows) console.log(String(r.at).slice(11, 19), "seq" + r.seq, String(r.text).slice(0, 30));
const room = await db.query("SELECT * FROM meeting_v2_room LIMIT 3;").catch((e) => [{ err: String(e).slice(0, 150) }]);
console.log("v2room:", JSON.stringify(room).slice(0, 500));
// 列出所有表
const info = await db.query("INFO FOR DB;").catch((e) => [{ err: String(e).slice(0, 200) }]);
const tables = Object.keys(info?.[0]?.[0]?.tables ?? info?.[0]?.tables ?? {});
console.log("tables-with-meeting:", tables.filter((t) => /meeting/.test(t)).join(", "));
await db.close().catch(() => undefined);
await browser.close();
