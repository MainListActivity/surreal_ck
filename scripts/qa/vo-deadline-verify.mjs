// deadline-retry 生产复测：高密度连发制造积压 → 全部收敛 completed、
// 零 run-canceled 终态失败；若发生 deadline 取消，run_generation>0 的行应 completed。
import fs from "node:fs";
import { login } from "./vo-drive.mjs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const key = "ve_3e76e3ceea1f1c91beed391b";
// 高密度无间隙连发 8 分钟
const log = { fired: 0, errors: 0 };
const end = Date.now() + 30 * 60_000;
let round = 0;
let bursting = true;
const burst = (async () => {
  while (Date.now() < end) {
    round += 1;
    const batch = Array.from({ length: 6 }, (_, i) => `g4dr2-r${round}-${i}-${Date.now().toString(36)}`);
    await Promise.all(batch.map(async (idempotencyKey) => {
      try {
        const r = await fetch(`https://l.maplayer.top/api/internal/workspaces/qa-d45-live2/employees/${key}/triggers`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ idempotencyKey, chainDepth: 0, payloadRef: "dr" }),
          signal: AbortSignal.timeout(20_000),
        });
        log.fired += 1;
        if (r.status !== 200) log.errors += 1;
      } catch { log.errors += 1; }
    }));
    if (round % 20 === 0) console.log(new Date().toISOString().slice(11, 19), `round-${round} fired=${log.fired}`);
  }
  bursting = false;
})();
await burst;
console.log("burst-done fired:", log.fired, "errors:", log.errors);
// 排空等待（reconcile/重试收敛）
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const q = async (sql, vars) => {
  try { const r = await db.query(sql, vars); return JSON.parse(JSON.stringify(r?.[0] ?? r ?? null)); }
  catch (e) { return { error: String(e).slice(0, 250) }; }
};
const settleEnd = Date.now() + 12 * 60_000;
let final = null;
while (Date.now() < settleEnd) {
  const nt = await q(`SELECT count() AS c FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") AND !(status IN ["completed", "failed"]) GROUP ALL;`);
  const c = Array.isArray(nt) ? nt[0]?.c : nt?.c;
  console.log(new Date().toISOString().slice(11, 19), "non-terminal:", c);
  if (c === 0) { final = true; break; }
  await new Promise((r) => setTimeout(r, 15_000));
}
// 终态分布 + run-canceled 检查 + 重试证据
const dist = await q(`SELECT status, count() AS c FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") GROUP BY status;`);
console.log("dist:", JSON.stringify(dist));
const canceled = await q(`SELECT count() AS c FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") AND error_message = "run-canceled" GROUP ALL;`);
console.log("run-canceled-failed-count(应0):", JSON.stringify(canceled));
const retried = await q(`SELECT id, status, attempts, run_generation, run_id, error_message FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") AND run_generation > 0 LIMIT 6;`);
console.log("retried-rows(run_generation>0):", JSON.stringify(retried).slice(0, 600));
const retriedCount = await q(`SELECT count() AS c FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") AND run_generation > 0 GROUP ALL;`);
console.log("retried-count:", JSON.stringify(retriedCount));

// deadline 取消行的终局：last_cancel_reason=window-lease-expired 的行应全部 completed（重试成功）
const dlRows = await q(`SELECT status, count() AS c FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") AND last_cancel_reason = "window-lease-expired" GROUP BY status;`);
console.log("deadline-aborted-rows-status-dist(应全completed):", JSON.stringify(dlRows));
const dlCount = await q(`SELECT count() AS c FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") AND last_cancel_reason = "window-lease-expired" GROUP ALL;`);
console.log("deadline-aborted-count:", JSON.stringify(dlCount));
// run_id 换代格式证据
const genRows = await q(`SELECT id, run_generation, run_id, status, attempts FROM employee_trigger WHERE string::starts_with(idempotency_key, "g4dr2-") AND run_generation > 0 LIMIT 4;`);
console.log("generation-rows:", JSON.stringify(genRows).slice(0, 700));

const effBad = await q(`SELECT count() AS c FROM employee_effect WHERE status != "committed" GROUP ALL;`);
console.log("non-committed-effects(应0):", JSON.stringify(effBad));
await db.close().catch(() => undefined);
await browser.close();
console.log("DR-VERIFY-DONE");
