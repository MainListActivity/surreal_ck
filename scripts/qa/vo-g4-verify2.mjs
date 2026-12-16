// Gate4 验证修正版：per-trigger effect 一对一 + 答复续跑 + 非终态扫描
import fs from "node:fs";
import { login } from "./vo-drive.mjs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const q = async (sql, vars) => {
  try { const r = await db.query(sql, vars); return JSON.parse(JSON.stringify(r?.[0] ?? r ?? null)); }
  catch (e) { return { error: String(e).slice(0, 250) }; }
};

// 1. effect 一对一聚合核对（全表）
const grouped = await q(`SELECT trigger, count() AS c, array::distinct(status) AS st FROM employee_effect GROUP BY trigger;`);
const grows = Array.isArray(grouped) ? grouped : [];
const multi = grows.filter((g) => g.c !== 1);
const nonCommitted = grows.filter((g) => !(Array.isArray(g.st) && g.st.length === 1 && g.st[0] === "committed"));
console.log("effect-grouped-triggers:", grows.length, "| 单trigger多effect(应0):", multi.length, "| 非committed(应0):", nonCommitted.length);

// 2. 非终态触发扫描（修正语法）
const nt = await q(`SELECT id, status, reason FROM employee_trigger WHERE !(status IN ["completed", "failed"]) LIMIT 10;`);
console.log("non-terminal-triggers:", JSON.stringify(nt).slice(0, 300));

// 3. attempts>1 的行（回收重跑证据）
const retried = await q(`SELECT id, status, attempts, idempotency_key FROM employee_trigger WHERE attempts > 1 LIMIT 8;`);
console.log("attempts>1:", JSON.stringify(retried).slice(0, 400));

// 4. 答复人类请求（record 强转修正）
const nid = "ofreq_office_task_gate4_wait_mxm00aim_a7639774ad";
const res = await q(
  `UPDATE type::record("user_notification", $k) MERGE { resolution: "重启恢复门验答复：续跑确认", resolved_at: time::now() } RETURN id, resolution;`,
  { k: nid },
);
console.log("resolution-written:", JSON.stringify(res).slice(0, 200));
// 5. 等任务续跑终态
const deadline = Date.now() + 4.5 * 60_000;
let finalStatus = null;
while (Date.now() < deadline) {
  const t = await q(`SELECT status FROM type::record("office_task", $t);`, { t: "gate4_wait_mxm00aim" });
  const row = Array.isArray(t) ? t[0] : t;
  if (row && row.status !== "blocked") { finalStatus = row.status; break; }
  await new Promise((r) => setTimeout(r, 10_000));
}
console.log("wait-task-final-status:", finalStatus);
const msgs = await q(`SELECT author, body FROM office_message WHERE task = type::record("office_task", $t) ORDER BY created_at ASC;`, { t: "gate4_wait_mxm00aim" });
console.log("msgs-after:", JSON.stringify(Array.isArray(msgs) ? msgs.slice(-3) : msgs).slice(0, 800));
const reports = await q(`SELECT author, task FROM office_report ORDER BY created_at DESC LIMIT 2;`);
console.log("latest-reports:", JSON.stringify(reports).slice(0, 400));
// 6. office-request-resolved 触发证据
const ort = await q(`SELECT id, status, reason FROM employee_trigger WHERE reason = "office-request-resolved" ORDER BY created_at DESC LIMIT 2;`);
console.log("request-resolved-triggers:", JSON.stringify(ort).slice(0, 400));
await db.close().catch(() => undefined);
await browser.close();
console.log("VERIFY2-DONE");
