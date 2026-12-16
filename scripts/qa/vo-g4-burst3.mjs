// Gate4 补证：无间隙高密度连发——lane 持续占满，确保重启瞬间必有在途/积压触发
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
      body: JSON.stringify({ idempotencyKey, chainDepth: 0, payloadRef: "b3" }),
      signal: AbortSignal.timeout(20_000),
    });
    const json = await r.json().catch(() => null);
    const row = { at, idempotencyKey, http: r.status, outcome: json?.outcome ?? null, triggerId: json?.triggerId ?? null };
    log.push(row);
    return row;
  } catch (e) {
    const row = { at, idempotencyKey, http: 0, outcome: null, triggerId: null, error: String(e).slice(0, 60) };
    log.push(row);
    return row;
  }
}
const end = Date.now() + Number(process.env.BURST_MINUTES || 18) * 60_000;
let round = 0;
while (Date.now() < end) {
  round += 1;
  const batch = Array.from({ length: 6 }, (_, i) => `g4b3-r${round}-${i}-${Date.now().toString(36)}`);
  const results = await Promise.all(batch.map(fire));
  const bad = results.filter((r) => r.outcome !== "completed" && r.outcome !== "coalesced").length;
  if (round % 5 === 0 || bad) console.log(new Date().toISOString().slice(11, 19), `round-${round}`, `bad=${bad}`);
  if (round % 10 === 0) fs.writeFileSync("/tmp/g4-burst3-log.json", JSON.stringify(log));
  // 无 sleep——靠 batch 自身耗时循环，lane 持续有积压
}
fs.writeFileSync("/tmp/g4-burst3-log.json", JSON.stringify(log));
console.log("burst3-done", round, "rounds");
