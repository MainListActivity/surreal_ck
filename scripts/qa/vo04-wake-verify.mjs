// VO04 office-request 全链验证：建模糊任务→投递→等员工提问→解答→唤醒→核员工状态
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/vo04-wake/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => { const line = [new Date().toISOString().slice(11, 19), ...a].join(" "); console.log(line); fs.appendFileSync(`${OUT}/log.txt`, line + "\n"); };
const TOKEN = fs.readFileSync("/tmp/qa-cust-token.txt", "utf8").trim();

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
for (;;) {
  let ok = false;
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
    if ((await input.count()) > 0) {
      await input.fill(process.env.QA_EMAIL);
      await frame.locator('input[type="password"]').first().fill(process.env.QA_PASSWORD);
      await frame.locator('button[type="submit"]').first().click();
      ok = true; break;
    }
  }
  if (ok) break;
  if (Date.now() > deadline) throw new Error("login timeout");
  await page.waitForTimeout(700);
}
await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
await page.waitForTimeout(4_000);
await page.goto("https://l.maplayer.top/w/qa-d45-live2/admin-console", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);

async function sql(q) {
  await page.locator("textarea").first().fill(q);
  await page.locator('button:has-text("执行")').first().click();
  await page.waitForTimeout(2_200);
  const jsonTab = page.locator('button:has-text("JSON"), [role="tab"]:has-text("JSON")').first();
  if ((await jsonTab.count()) > 0) await jsonTab.click();
  await page.waitForTimeout(500);
  const text = await page.evaluate(() => {
    const pre = document.querySelector("pre") || document.querySelector(".result-json, .json-output, code");
    return pre ? pre.textContent : "";
  });
  try { return JSON.parse(text)[0]; } catch { return { raw: text?.slice(0, 300) }; }
}

// 1. 找活跃虚拟员工
const emps = await sql(`SELECT id, kind, virtual_profile.status AS vstatus, display_name FROM user WHERE kind = 'virtual';`);
log("employees:", JSON.stringify(emps).slice(0, 300));
const emp = Array.isArray(emps) ? emps.find((e) => e.vstatus === "active") ?? emps[0] : null;
if (!emp) { log("NO-VIRTUAL-EMPLOYEE"); process.exit(1); }
log("using employee:", JSON.stringify(emp.id));

// 2. 建模糊任务
const goal = "整理一下那个材料。";
const created = await sql(`CREATE office_task CONTENT { goal: ${JSON.stringify(goal)}, assignee: ${emp.id}, brief: { ask_human: { prompt: "材料口径以盖章件还是扫描件为准？", question_type: "free-text" } } } RETURN AFTER;`);
log("task-created:", JSON.stringify(created).slice(0, 300));
const taskRow = Array.isArray(created) ? created[0] : created;
if (!taskRow?.id) { log("TASK-CREATE-FAILED"); process.exit(1); }

// 3. 投递
const taskId = String(taskRow.id).replace(/⟨|⟩/g, "");
const disp = await fetch(`https://l.maplayer.top/api/workspaces/qa-d45-live2/office/tasks/${encodeURIComponent(taskId)}/dispatch`, {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
});
log("dispatch-status:", disp.status, (await disp.text()).slice(0, 200));

// 4. 等员工提问（最长 6 分钟）
let note = null;
for (let i = 0; i < 36; i++) {
  await page.waitForTimeout(10_000);
  const rows = await sql(`SELECT id, title, resolved_at, payload FROM user_notification WHERE purpose = 'office-request' ORDER BY created_at DESC LIMIT 3;`);
  if (Array.isArray(rows) && rows.length > 0) { note = rows[0]; log("request-appeared:", JSON.stringify(note).slice(0, 300)); break; }
  if (i % 6 === 5) log("waiting-request...", i);
}
if (!note) { log("NO-REQUEST-IN-6MIN"); await page.screenshot({ path: `${OUT}/timeout.png` }); process.exit(2); }

// 5. 解答（CAS 直写，同浏览器路径）
const nid = String(note.id);
const answerResult = await sql(`UPDATE ${nid} SET answer = { action: "answered", text: "按扫描件口径整理即可", at: time::now() }, resolution = "按扫描件口径整理即可", resolved_at = time::now() WHERE resolved_at = NONE RETURN AFTER;`);
log("resolved:", JSON.stringify(answerResult).slice(0, 250));

// 6. 唤醒
const wakeId = nid.replace(/⟨|⟩/g, "");
const wake = await fetch(`https://l.maplayer.top/api/workspaces/qa-d45-live2/office/requests/${encodeURIComponent(wakeId)}/wake`, {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
});
log("wake-status:", wake.status, (await wake.text()).slice(0, 250));

// 7. 幂等重放
const wake2 = await fetch(`https://l.maplayer.top/api/workspaces/qa-d45-live2/office/requests/${encodeURIComponent(wakeId)}/wake`, {
  method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
});
log("wake-replay-status:", wake2.status, (await wake2.text()).slice(0, 200));

// 8. 核员工状态/任务进展
await page.waitForTimeout(20_000);
const finalEmp = await sql(`SELECT id, virtual_profile.status AS vstatus FROM user WHERE id = ${emp.id};`);
log("employee-final:", JSON.stringify(finalEmp).slice(0, 200));
const finalTask = await sql(`SELECT id, status FROM office_task WHERE id = ${taskRow.id};`);
log("task-final:", JSON.stringify(finalTask).slice(0, 200));
log("DONE");
await browser.close();
