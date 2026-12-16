// Gate4 准备：创建 ask_human 任务（进 blocked/waiting 态）+ 幂等基线 probe
import { login } from "./vo-drive.mjs";
import fs from "node:fs";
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
// 1. ask_human 任务 → PM 发起人类请求后任务 blocked（等待态业务证据）
const taskId = `gate4_wait_${Date.now().toString(36)}`;
const created = await q(
  `CREATE type::record("office_task", $tid) CONTENT {
    goal: "QA门验：重启恢复等待态任务",
    completion: "人类答复后交付报告",
    assigner: user:lem4gcy6o2z0yvza9kr0,
    assignee: user:ve_3e76e3ceea1f1c91beed391b,
    status: "open",
    brief: { ask_human: { prompt: "重启恢复门验：请答复任意内容以完成续跑", question_type: "free-text" } }
  } RETURN id;`,
  { tid: taskId },
);
console.log("wait-task:", taskId, JSON.stringify(created).slice(0, 150));
// 2. 等 blocked
const deadline = Date.now() + 3.5 * 60_000;
let blocked = false;
while (Date.now() < deadline && !blocked) {
  const t = await q(`SELECT status, waiting_on FROM type::record("office_task", $tid);`, { tid: taskId });
  const row = Array.isArray(t) ? t[0] : t;
  console.log(new Date().toISOString().slice(11, 19), "status:", row?.status ?? "?", "waiting_on:", row?.waiting_on ?? "-");
  if (row?.status === "blocked") { blocked = true; fs.writeFileSync("/tmp/g4-waiting", JSON.stringify({ taskId, waitingOn: row.waiting_on })); }
  else await new Promise((r) => setTimeout(r, 10_000));
}
console.log("blocked-reached:", blocked);
await db.close().catch(() => undefined);
await browser.close();
