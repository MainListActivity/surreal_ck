// Gate1 投递观察：轮询 employee_trigger/risk_check_run/user_notification 直至出现或超时
import { login } from "./vo-drive.mjs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const q = async (sql) => {
  try { const r = await db.query(sql); return JSON.parse(JSON.stringify(r?.[0] ?? r ?? null)); }
  catch (e) { return { error: String(e).slice(0, 200) }; }
};
const deadline = Date.now() + 6 * 60_000;
let final = null;
while (Date.now() < deadline) {
  const trig = await q(`SELECT id, reason, status, idempotency_key, error_message, created_at FROM employee_trigger WHERE reason = "daily-claims-risk" ORDER BY created_at DESC LIMIT 2;`);
  const rows = Array.isArray(trig) ? trig : [];
  console.log(new Date().toISOString(), "triggers:", rows.length, rows[0]?.status ?? "-");
  if (rows.length && (rows[0].status === "completed" || rows[0].status === "failed")) { final = rows[0]; break; }
  await new Promise((r) => setTimeout(r, 15_000));
}
const run = await q(`SELECT * FROM risk_check_run ORDER BY started_at DESC LIMIT 2;`);
const notif = await q(`SELECT id, purpose, created_at, payload FROM user_notification WHERE purpose = "claims-risk" ORDER BY created_at DESC LIMIT 4;`);
console.log("FINAL-TRIGGER:", JSON.stringify(final));
console.log("RISK-RUN:", JSON.stringify(run).slice(0, 800));
console.log("NOTIF:", JSON.stringify(notif).slice(0, 1500));
// 收件箱截图
await page.goto("https://l.maplayer.top/w/qa-d45-live2/office", { waitUntil: "domcontentloaded" }).catch(() => undefined);
await page.waitForTimeout(5_000);
await page.getByText("办公室", { exact: true }).first().click().catch(() => undefined);
await page.waitForTimeout(5_000);
await page.screenshot({ path: "/tmp/g1-inbox-final.png" });
await db.close().catch(() => undefined);
await browser.close();
