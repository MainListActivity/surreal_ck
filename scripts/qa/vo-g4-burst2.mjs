// Gate4 重启窗口高密度连发：每轮并发 8 枚 qa-probe（lane 串行排空 → 积压），
// 覆盖 origin 激活重启瞬间；在途/积压触发被杀后须由 reconcile 回收且 exactly-once。
import fs from "node:fs";
const token = fs.readFileSync("/tmp/g4-admin-token", "utf8").trim();
const key = "ve_3e76e3ceea1f1c91beed391b";
const log = [];
async function fire(idempotencyKey) {
  const at = new Date().toISOString();
  try {
    const r = await fetch(`https://l.maplayer.top/api/internal/workspaces/qa-d45-live2/employees/${key}/triggers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey, chainDepth: 0, payloadRef: idempotencyKey.slice(-12) }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await r.json().catch(() => null);
    const row = { at, idempotencyKey, http: r.status, outcome: json?.outcome ?? null, triggerId: json?.triggerId ?? null, error: json?.error ?? null };
    log.push(row);
    return row;
  } catch (e) {
    const row = { at, idempotencyKey, http: 0, outcome: null, triggerId: null, error: `net:${String(e).slice(0, 80)}` };
    log.push(row);
    return row;
  }
}
const durMin = Number(process.env.BURST_MINUTES || 20);
const end = Date.now() + durMin * 60_000;
let round = 0;
while (Date.now() < end) {
  round += 1;
  const batch = Array.from({ length: 8 }, (_, i) => `g4b2-r${round}-${i}-${Date.now().toString(36)}`);
  const results = await Promise.all(batch.map(fire));
  const ok = results.filter((r) => r.outcome === "completed" || r.outcome === "coalesced").length;
  const neterr = results.filter((r) => r.http === 0).length;
  const other = results.length - ok - neterr;
  console.log(new Date().toISOString().slice(11, 19), `round-${round}`, `ok=${ok}`, `neterr=${neterr}`, `other=${other}`);
  fs.writeFileSync("/tmp/g4-burst2-log.json", JSON.stringify(log, null, 1));
  await new Promise((r) => setTimeout(r, 12_000));
}
fs.writeFileSync("/tmp/g4-burst2-log.json", JSON.stringify(log, null, 1));
console.log("burst2-done rounds:", round);
