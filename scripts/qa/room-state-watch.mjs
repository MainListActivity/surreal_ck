// 会议房状态持续监听：一次登录，SQL 控制台循环查 meeting_v2_room
import { chromium } from "playwright";
import fs from "node:fs";
const ROOM = process.argv[2];
const OUT = process.argv[3] || "/home/ubuntu/qa-d45/room-watch.log";
if (!ROOM) { console.error("usage: room-state-watch.mjs <roomid> [out]"); process.exit(1); }
fs.writeFileSync(OUT, "");
const log = (line) => { fs.appendFileSync(OUT, line + "\n"); };
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/admin-console", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
const SQL = `SELECT revision, state.ended AS ended, state.members AS members, state.guests AS guests, state.media AS media, state.version AS version FROM meeting_v2_room WHERE id = meeting_v2_room:${ROOM};`;
const box = page.locator("textarea").first();
await box.fill(SQL);
console.error("watcher-ready");
for (let i = 0; i < 240; i++) {
  try {
    await page.locator('button:has-text("执行")').first().click();
    await page.waitForTimeout(1200);
    const jsonTab = page.locator('button:has-text("JSON"), [role="tab"]:has-text("JSON")').first();
    if ((await jsonTab.count()) > 0) await jsonTab.click();
    await page.waitForTimeout(400);
    const text = await page.evaluate(() => {
      const pre = document.querySelector("pre") || document.querySelector(".result-json, .json-output, code");
      return pre ? pre.textContent : document.body.innerText.slice(0, 2000);
    });
    log(`=== ${new Date().toISOString().slice(11, 19)} ===`);
    log((text ?? "").slice(0, 1500));
  } catch (e) { log(`err ${String(e).slice(0, 100)}`); }
  await page.waitForTimeout(2600);
}
await browser.close();
