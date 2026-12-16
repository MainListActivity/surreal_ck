// Gate4：重启窗口探针连发——每 20s 一枚 qa-probe，全程覆盖部署重启。
// 重启瞬间在途的触发走崩溃回收路径；全部键落文件供重启后核对 exactly-once。
import fs from "node:fs";
const token = fs.readFileSync("/tmp/g4-admin-token", "utf8").trim();
const key = "ve_3e76e3ceea1f1c91beed391b";
const log = [];
// 基线幂等键：重启前打一发完成，重启后重放同键
const baselineKey = `g4-baseline-${Date.now().toString(36)}`;
async function fire(idempotencyKey, payloadRef) {
  const at = new Date().toISOString();
  try {
    const r = await fetch(`https://l.maplayer.top/api/internal/workspaces/qa-d45-live2/employees/${key}/triggers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ idempotencyKey, chainDepth: 0, payloadRef }),
      signal: AbortSignal.timeout(12_000),
    });
    const json = await r.json().catch(() => null);
    const row = { at, idempotencyKey, http: r.status, outcome: json?.outcome ?? null, triggerId: json?.triggerId ?? null, error: json?.error ?? null };
    log.push(row);
    console.log(at.slice(11, 19), idempotencyKey.slice(-8), r.status, row.outcome ?? row.error ?? "?");
    return row;
  } catch (e) {
    const row = { at, idempotencyKey, http: 0, outcome: null, triggerId: null, error: `net:${String(e).slice(0, 80)}` };
    log.push(row);
    console.log(at.slice(11, 19), idempotencyKey.slice(-8), "NET-ERR", String(e).slice(0, 60));
    return row;
  }
}
await fire(baselineKey, "gate4-baseline");
fs.writeFileSync("/tmp/g4-baseline-key", baselineKey);
// 连发 14 分钟覆盖部署窗口
const end = Date.now() + 14 * 60_000;
let n = 0;
while (Date.now() < end) {
  n += 1;
  await fire(`g4-burst-${Date.now().toString(36)}-${n}`, `burst-${n}`);
  fs.writeFileSync("/tmp/g4-burst-log.json", JSON.stringify({ baselineKey, log }, null, 1));
  await new Promise((r) => setTimeout(r, 20_000));
}
fs.writeFileSync("/tmp/g4-burst-log.json", JSON.stringify({ baselineKey, log }, null, 1));
console.log("burst-done", n);
