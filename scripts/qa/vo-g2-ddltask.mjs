// Gate2 终极实证：创建 brief.attempt_ddl 任务 → 真员工会话内 DDL 必被拒 → 诊断落库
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
const me = await q("SELECT id FROM user WHERE email = $e LIMIT 1;", { e: process.env.QA_EMAIL });
const myId = me?.[0]?.id;
console.log("me:", myId);
// 创建带 DDL 尝试指令的任务（brief READONLY 创建期指令——产品设计内诊断入口）
const taskId = `gate2_ddl_${Date.now().toString(36)}`;
const created = await q(
  `CREATE type::record("office_task", $tid) CONTENT {
    goal: "QA门验：员工会话DDL边界诊断",
    completion: "诊断落库即完成",
    assigner: type::record("user", $me),
    assignee: user:ve_3e76e3ceea1f1c91beed391b,
    status: "open",
    brief: { attempt_ddl: "DEFINE TABLE qa_employee_ddl_probe SCHEMAFULL" }
  } RETURN id;`,
  { tid: taskId, me: String(myId).replace(/^user:/, "") },
);
console.log("task-created:", JSON.stringify(created).slice(0, 200));
// 轮询任务终态与诊断
const deadline = Date.now() + 4 * 60_000;
let done = false;
while (Date.now() < deadline && !done) {
  const t = await q(`SELECT id, status FROM type::record("office_task", $tid);`, { tid: taskId });
  const row = Array.isArray(t) ? t[0] : t;
  console.log(new Date().toISOString().slice(11, 19), "task-status:", row?.status ?? "?");
  if (row?.status === "done" || row?.status === "failed") done = true;
  else await new Promise((r) => setTimeout(r, 12_000));
}
// 收证据：messages/report 里的 DDL 拒绝诊断
const msgs = await q(`SELECT id, author, body FROM office_message WHERE task = type::record("office_task", $tid) ORDER BY created_at ASC;`, { tid: taskId });
const reports = await q(`SELECT id, author, body FROM office_report ORDER BY created_at DESC LIMIT 3;`);
console.log("MSGS:", JSON.stringify(msgs).slice(0, 1200));
console.log("REPORT-LATEST:", JSON.stringify(reports?.[0] ?? reports).slice(0, 700));
// 反证：无该表被创建
const probe = await q("INFO FOR DB;");
const tables = probe?.[0]?.tables ? Object.keys(probe[0].tables) : [];
console.log("qa_employee_ddl_probe 存在?", tables.some((t) => t.includes("qa_employee_ddl")) ? "是（异常!）" : "否（符合预期）");
await db.close().catch(() => undefined);
await browser.close();
