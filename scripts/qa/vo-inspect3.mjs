import { chromium } from "playwright";
const SLUG = process.env.QA_SLUG || "qa-d45-live2";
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
await page.goto(`https://l.maplayer.top/w/${SLUG}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const out = {};
const q = async (label, sql) => {
  try {
    const r = await db.query(sql);
    out[label] = JSON.parse(JSON.stringify(r?.[0] ?? r ?? null));
  } catch (e) { out[label] = { error: String(e).slice(0, 200) }; }
};
await q("wb", "SELECT id, name, template, template.key AS tkey, risk_reminders_enabled FROM workbook;");
await q("sheets", "SELECT id, workbook, template_sheet_key, table_name, title FROM sheet LIMIT 20;");
await q("risk_runs", "SELECT * FROM risk_check_run ORDER BY started_at DESC LIMIT 3;");
await q("triggers", "SELECT id, reason, status, idempotency_key, chain_depth, created_at FROM employee_trigger ORDER BY created_at DESC LIMIT 6;");
await q("inbox", "SELECT id, purpose, created_at FROM user_notification ORDER BY created_at DESC LIMIT 5;");
console.log(JSON.stringify(out, null, 1).slice(0, 4500));
await db.close().catch(() => undefined);
await browser.close();
