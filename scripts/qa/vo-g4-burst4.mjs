// SIGKILL 演练连发：无间隙高密度，键前缀 g4kill-，供 kill 后孤儿 lease 回收取证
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
      body: JSON.stringify({ idempotencyKey, chainDepth: 0, payloadRef: "kill-drill" }),
      signal: AbortSignal.timeout(20_000),
    });
    const json = await r.json().catch(() => null);
    log.push({ at, idempotencyKey, http: r.status, outcome: json?.outcome ?? null, triggerId: json?.triggerId ?? null });
    return;
  } catch (e) {
    log.push({ at, idempotencyKey, http: 0, outcome: null, triggerId: null, error: String(e).slice(0, 60) });
  }
}
const end = Date.now() + Number(process.env.BURST_MINUTES || 25) * 60_000;
let round = 0;
while (Date.now() < end) {
  round += 1;
  const batch = Array.from({ length: 6 }, (_, i) => `g4kill-r${round}-${i}-${Date.now().toString(36)}`);
  await Promise.all(batch.map(fire));
  if (round % 10 === 0) {
    console.log(new Date().toISOString().slice(11, 19), `round-${round}`);
    fs.writeFileSync("/tmp/g4-burst4-log.json", JSON.stringify(log));
  }
}
fs.writeFileSync("/tmp/g4-burst4-log.json", JSON.stringify(log));
console.log("burst4-done", round);
