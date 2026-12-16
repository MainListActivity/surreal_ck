// #798 case② 辅助探针：查 workflow_run 状态分布 + 对已完成 run 探 recover 响应。
import { chromium } from "playwright";
const BASE = "https://l.maplayer.top";
const API = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const owner = { email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD };
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN" });
const page = await ctx.newPage();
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
const runs = await db.query("SELECT id, status, created_at, updated_at FROM workflow_run ORDER BY created_at DESC LIMIT 8;").catch((e) => [{ err: String(e).slice(0, 200) }]);
console.log("workflow-runs:", JSON.stringify(runs).slice(0, 1600));
await db.close().catch(() => undefined);
// 对最近一个 succeeded 的 run 探 recover
const rows = runs?.[0] ?? [];
const done = Array.isArray(rows) ? rows.find((r) => r.status === "success") : null;
if (done) {
  const runId = String(done.id).replace(/^workflow_run:/, "");
  for (const candidate of [runId, String(done.id)]) {
    const res = await fetch(`${API}/api/chat/runs/${encodeURIComponent(candidate)}/recover`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    const text = await res.text();
    console.log(`recover-probe ${candidate.slice(0, 40)}:`, res.status, text.slice(0, 300));
  }
} else {
  console.log("no completed run found");
}
await browser.close();
