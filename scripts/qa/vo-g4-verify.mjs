// Gate4 重启后验证：exactly-once + 回收 + 幂等重放 + waiting 续跑
import fs from "node:fs";
import { login } from "./vo-drive.mjs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
fs.writeFileSync("/tmp/g4-admin-token", token);
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const q = async (sql, vars) => {
  try { const r = await db.query(sql, vars); return JSON.parse(JSON.stringify(r?.[0] ?? r ?? null)); }
  catch (e) { return { error: String(e).slice(0, 250) }; }
};

// 1. 全部 burst 键的 trigger 行收敛核对
const burstLog = JSON.parse(fs.readFileSync("/tmp/g4-burst2-log.json", "utf8"));
const keys = burstLog.map((r) => r.idempotencyKey);
console.log("burst-keys-total:", keys.length);
const triggers = await q(
  `SELECT id, idempotency_key, status, attempts, result FROM employee_trigger
   WHERE idempotency_key INSIDE $keys;`,
  { keys },
);
const rows = Array.isArray(triggers) ? triggers : [];
console.log("trigger-rows-found:", rows.length);
const dup = keys.length - new Set(keys).size;
console.log("dup-keys-in-log(应为0):", dup);
const byKey = new Map();
for (const r of rows) {
  const k = String(r.idempotency_key);
  byKey.set(k, (byKey.get(k) ?? 0) + 1);
}
const multi = [...byKey.entries()].filter(([, c]) => c > 1);
console.log("同键多行(应为0):", multi.length);
const statusCount = {};
for (const r of rows) statusCount[r.status] = (statusCount[r.status] ?? 0) + 1;
console.log("status-distribution:", JSON.stringify(statusCount));

// 2. 每个 trigger 的 effect 恰好一行 committed
const trigIds = rows.map((r) => String(r.id));
const effects = await q(
  `SELECT effect_key, trigger, status FROM employee_effect WHERE trigger INSIDE $ids;`,
  { ids: trigIds },
);
const effRows = Array.isArray(effects) ? effects : [];
const perTrig = new Map();
for (const e of effRows) {
  const t = String(e.trigger);
  perTrig.set(t, (perTrig.get(t) ?? 0) + 1);
}
const badEffects = [...perTrig.entries()].filter(([, c]) => c !== 1);
const completedNoEffect = rows.filter((r) => r.status === "completed" && !perTrig.has(String(r.id)));
console.log("effect-rows:", effRows.length, "非恰好1行的trigger(应0):", badEffects.length, "completed却无effect(应0):", completedNoEffect.length);

// 3. 基线键重放 → coalesced，effect 仍一行
const baselineKey = fs.readFileSync("/tmp/g4-baseline-key", "utf8").trim();
const replay = await fetch(`https://l.maplayer.top/api/internal/workspaces/qa-d45-live2/employees/ve_3e76e3ceea1f1c91beed391b/triggers`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ idempotencyKey: baselineKey, chainDepth: 0, payloadRef: "gate4-baseline-replay" }),
});
const replayJson = await replay.json();
console.log("baseline-replay:", replay.status, JSON.stringify(replayJson));
const baseTrig = await q(`SELECT id FROM employee_trigger WHERE idempotency_key = $k;`, { k: baselineKey });
const baseRow = Array.isArray(baseTrig) ? baseTrig[0] : null;
if (baseRow) {
  const eff = await q(`SELECT effect_key FROM employee_effect WHERE trigger = $t;`, { t: baseRow.id });
  console.log("baseline-effects-count(应1):", Array.isArray(eff) ? eff.length : "?");
}

// 4. 残留非终态触发（应只有 waiting）
const nonTerminal = await q(`SELECT id, status, reason FROM employee_trigger WHERE status NOT INSIDE ["completed", "failed"] LIMIT 10;`);
console.log("non-terminal:", JSON.stringify(nonTerminal).slice(0, 400));

// 5. waiting 任务续跑：答复人类请求
const waitInfo = JSON.parse(fs.readFileSync("/tmp/g4-waiting", "utf8"));
console.log("wait-task:", waitInfo.taskId);
const notif = await q(`SELECT id, resolution FROM user_notification WHERE purpose = "office-request" AND task = type::record("office_task", $t) ORDER BY created_at DESC LIMIT 1;`, { t: waitInfo.taskId });
const nRow = Array.isArray(notif) ? notif[0] : null;
console.log("office-request-notification:", nRow?.id, "resolved:", nRow?.resolution ? "yes" : "no");
if (nRow && !nRow.resolution) {
  // 经产品入口答复——模拟收件人 resolution 写入（与 UI 同一数据路径）
  const res = await q(
    `UPDATE $nid SET resolution = "重启恢复门验答复：续跑确认", resolved_at = time::now() RETURN id;`,
    { nid: nRow.id },
  );
  console.log("resolution-written:", JSON.stringify(res).slice(0, 150));
  // 等任务续跑完成
  const deadline = Date.now() + 4 * 60_000;
  let finalStatus = null;
  while (Date.now() < deadline) {
    const t = await q(`SELECT status FROM type::record("office_task", $t);`, { t: waitInfo.taskId });
    const row = Array.isArray(t) ? t[0] : t;
    if (row?.status !== "blocked") { finalStatus = row?.status; break; }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  console.log("wait-task-final-status:", finalStatus);
  const msgs = await q(`SELECT author, body FROM office_message WHERE task = type::record("office_task", $t) ORDER BY created_at ASC;`, { t: waitInfo.taskId });
  console.log("task-msgs:", JSON.stringify(msgs).slice(0, 700));
}
await db.close().catch(() => undefined);
await browser.close();
console.log("VERIFY-DONE");
