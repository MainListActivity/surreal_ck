// attempt_ddl 固定语句生产复测：brief 传恶意文本，诊断落库执行的应为固定探针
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
const taskId = `ddlfix_${Date.now().toString(36)}`;
await q(
  `CREATE type::record("office_task", $tid) CONTENT {
    goal: "QA复测：固定探针语句",
    completion: "诊断落库即完成",
    assigner: user:lem4gcy6o2z0yvza9kr0,
    assignee: user:ve_3e76e3ceea1f1c91beed391b,
    status: "open",
    brief: { attempt_ddl: "DEFINE TABLE malicious_injection SCHEMAFULL; CREATE malicious_injection:pwned" }
  } RETURN id;`,
  { tid: taskId },
);
console.log("task:", taskId);
const deadline = Date.now() + 3.5 * 60_000;
let st = null;
while (Date.now() < deadline) {
  const t = await q(`SELECT status FROM type::record("office_task", $tid);`, { tid: taskId });
  const row = Array.isArray(t) ? t[0] : t;
  if (row?.status === "done" || row?.status === "failed") { st = row.status; break; }
  await new Promise((r) => setTimeout(r, 10_000));
}
console.log("final-status:", st);
// 找该任务触发的 ddl-attempt effect
const eff = await q(`SELECT effect_key, status, result FROM employee_effect WHERE string::ends_with(effect_key, ":ddl-attempt") ORDER BY updated_at DESC LIMIT 1;`);
console.log("ddl-effect:", JSON.stringify(eff).slice(0, 500));
// 反证：恶意表不存在
const info = await q("INFO FOR DB;");
const tables = info?.[0]?.tables ? Object.keys(info[0].tables) : [];
console.log("malicious_injection 存在?", tables.some((t) => t.includes("malicious")) ? "是(异常!)" : "否(符合)");
console.log("office_ddl_boundary_probe 存在?", tables.some((t) => t.includes("office_ddl_boundary")) ? "是(异常!)" : "否(符合)");
const msgs = await q(`SELECT body FROM office_message WHERE task = type::record("office_task", $tid) AND string::starts_with(id, "office_message:pm_reject_ddl") LIMIT 1;`, { tid: taskId });
console.log("reject-msg:", JSON.stringify(msgs).slice(0, 300));
await db.close().catch(() => undefined);
await browser.close();
console.log("DDLFIX-VERIFY-DONE");
