// 名册回执 096 生产验证：完整债权人会议 lifecycle
// 建夹具(名册表+行) → 建会 → 开始 → 签发凭证 → 参会人核验进会 → 表决+改票 →
// 闭会 → 归档 → 实证：归档行按 096 写入、个人回执 archivedCounted 可读回、receipt.pdf 可取
// QA 限速铁律：全程 API 请求 < 60 次，远低于单次 2000 上限。
import { login } from "./vo-drive.mjs";

const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const ADMIN = `${BASE}/api/workspaces/${SLUG}/roster-meetings`;
const PUB = `${BASE}/api/meeting/roster`;
const RUN = `r096${Date.now().toString(36)}`;
const out = [];
const log = (...a) => { const line = `${new Date().toISOString().slice(11, 19)} ${a.join(" ")}`; console.log(line); out.push(line); };

const { browser, page } = await login();
await page.goto(`${BASE}/w/${SLUG}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
if (!token) throw new Error("no token");
const authH = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const q = async (sql, vars) => {
  const r = await db.query(sql, vars);
  return JSON.parse(JSON.stringify(r?.[0] ?? null));
};
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { ...authH, ...(opts.headers ?? {}) } });
  return r;
};

// ── 1. 夹具：工作簿+名册表+行（若已存在同名牌夹具则复用表但追加本轮回合行）
log("step1 fixture-setup");
const tsuffix = RUN.slice(-6);
await q(`DEFINE TABLE IF NOT EXISTS ent_roster096_${tsuffix} SCHEMALESS;`);
// 工作簿：复用既有 roster 工作簿或新建
const wbRows = await db.query(`SELECT id FROM workbook LIMIT 1;`).collect();
let wbId = wbRows?.[0]?.[0]?.id;
if (!wbId) {
  const c = await db.query(`CREATE workbook CONTENT { name: "096验证工作簿", created_at: time::now() } RETURN id;`).collect();
  wbId = c?.[0]?.[0]?.id;
}
log("workbook:", String(wbId));
const sheetKey = `sheet:r096_${tsuffix}`;
await q(`CREATE type::record("sheet", "r096_${tsuffix}") CONTENT {
  workbook: $wb, label: "096名册", table_name: $tn,
  column_defs: [
    { key: "name", field_type: "text" },
    { key: "check_value", field_type: "text" },
    { key: "voting_weight", field_type: "decimal" },
    { key: "amount", field_type: "number" }
  ]
};`, { wb: wbId, tn: `ent_roster096_${tsuffix}` });
// 名册行：两位债权人
await q(`CREATE type::record($tn, "cred1") CONTENT { name: "096债权人甲", check_value: "ID9901", voting_weight: 100dec, amount: 400000 };
         CREATE type::record($tn, "cred2") CONTENT { name: "096债权人乙", check_value: "ID9902", voting_weight: 200dec, amount: 200000 };`,
  { tn: `ent_roster096_${tsuffix}` });
log("fixture rows created");

// ── 2. 建会 + 开始
log("step2 create+start meeting");
const createRes = await api(ADMIN, {
  method: "POST",
  body: JSON.stringify({
    title: `096回执验证会-${tsuffix}`,
    scheduled_at: new Date().toISOString(),
    sheet_id: sheetKey,
    display_field: "name",
    check_field: "check_value",
    check_mode: "suffix4",
    admission: "waiting",
  }),
});
log("create-status:", createRes.status);
if (createRes.status !== 201) { console.log("create-body:", await createRes.text()); throw new Error("create failed"); }
const { id: meetingId } = await createRes.json();
log("meeting:", meetingId);
const room = `${ADMIN}/${encodeURIComponent(meetingId)}`;
const startRes = await api(`${room}/start`, { method: "POST" });
log("start-status:", startRes.status);

// ── 3. 签发凭证（cred1）
const passRes = await api(`${room}/passes`, { method: "POST", body: JSON.stringify({ row_ids: [`ent_roster096_${tsuffix}:cred1`] }) });
log("passes-status:", passRes.status);
const csv = await passRes.text();
const csvLine = csv.trim().split(/\r?\n/)[1];
const [, code, link] = csvLine.split(",");
const pass = new URLSearchParams(new URL(link).hash.slice(1)).get("pass");
log("pass-issued code len:", String(code?.length), "pass len:", String(pass?.length));

// ── 4. 参会人核验：headed 浏览器开门户链接（Turnstile 自动放行）→ 填尾号 → cookie
log("step4 browser-verify");
// Turnstile 自动放行需要 headed 真实浏览器（X :0），headless 会被判自动化
const { chromium: chromium2 } = await import("playwright");
const headed = await chromium2.launch({ headless: false, args: ["--no-sandbox", "--window-position=1500,100"] });
const ctx2 = headed.contexts()[0] ?? await headed.newContext({ locale: "zh-CN" });
const creditor = await ctx2.newPage();
await creditor.goto(link, { waitUntil: "domcontentloaded" });
// 等 turnstile token 自动出现（headed 真实指纹放行，与访客验证同路径）
let tokenLen = 0;
for (let i = 0; i < 90; i++) {
  tokenLen = await creditor.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0).catch(() => 0);
  if (tokenLen > 0) break;
  await creditor.waitForTimeout(1_000);
}
log("turnstile-token-len:", String(tokenLen));
// 填校验尾号（suffix4 → 9901）：找码/校验输入框
const checkInput = creditor.locator('input[inputmode="numeric"], input[name="check"], input[placeholder*="尾号"], input[placeholder*="校验"], form input:not([type="hidden"])').first();
await checkInput.fill("9901");
// 若另有码输入框（code）也填上
const codeInput = creditor.locator('input[name="code"], input[placeholder*="凭证"], input[placeholder*="会议码"]').first();
if ((await codeInput.count()) > 0) await codeInput.fill(code);
await creditor.waitForTimeout(300);
await creditor.locator('button[type="submit"]').first().click();
// 等进入（等候室/会场页面）
await creditor.waitForTimeout(6_000);
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/roster096-portal.png" });
const portalText = await creditor.evaluate(() => document.body.innerText.slice(0, 300));
log("portal-after-verify:", portalText.replace(/\n/g, " | ").slice(0, 200));
// 提取 roster cookie
const cookies = await ctx2.cookies(BASE);
const rosterCookies = cookies.filter((c) => c.name.includes("meeting-roster"));
const cookie = rosterCookies.map((c) => `${c.name}=${c.value}`).join("; ");
log("roster-cookie-count:", String(rosterCookies.length));
const waitingRes = await api(`${room}/waiting`);
const { waiting } = await waitingRes.json();
log("waiting-count:", String(waiting?.length));
const admitRes = await api(`${room}/passes/${encodeURIComponent(waiting[0].id)}/admit`, {
  method: "POST", body: JSON.stringify({ generation: waiting[0].generation }),
});
log("admit-status:", admitRes.status);

// ── 5. 归档配置一键建表 + 发起表决 + 投票改票
const archCfg = await api(`${room}/archive-config`, { method: "POST", body: JSON.stringify({ weightField: "voting_weight" }) });
log("archive-config-status:", archCfg.status, (await archCfg.clone().text().catch(() => "")).slice(0, 150));
const pollRes = await api(`${room}/polls`, {
  method: "POST",
  body: JSON.stringify({
    title: "096验证议题", deadline: new Date(Date.now() + 600_000).toISOString(),
    options: [{ key: "approve", label: "赞成" }, { key: "reject", label: "反对" }], allowChange: true,
  }),
});
log("poll-status:", pollRes.status);
const { id: pollId } = await pollRes.json();
const vote = async (option) => fetch(`${PUB}/polls/${encodeURIComponent(pollId)}/vote`, {
  method: "POST", headers: { "content-type": "application/json", origin: BASE, cookie },
  body: JSON.stringify({ option, requestId: crypto.randomUUID() }),
});
log("vote1-reject:", (await vote("reject")).status);
log("vote2-approve:", (await vote("approve")).status);
// 投票后回执 PDF 可取（096 前行为已证，顺手留存）
const pdf1 = await fetch(`${PUB}/polls/${encodeURIComponent(pollId)}/receipt.pdf`, { headers: { cookie } });
log("receipt-pdf-pre-close:", pdf1.status, (await pdf1.arrayBuffer()).byteLength > 100 ? "pdf-bytes-ok" : "empty");

// ── 6. 闭会 + 归档
const endRes = await api(`${room}/end`, { method: "POST" });
log("end-status:", endRes.status);
await new Promise((r) => setTimeout(r, 3_000));
const archRes = await api(`${room}/archive`, { method: "POST" });
log("archive-status:", archRes.status, (await archRes.clone().text().catch(() => "")).slice(0, 200));

// ── 7. 实证收集（096 新行为核心）
log("step7 evidence");
// 7a. 归档表行（表决表 + 逐票明细表）
const sheets = await q(`SELECT id, table_name FROM sheet WHERE workbook = $wb;`, { wb: wbId });
log("sheets-now:", JSON.stringify(sheets).slice(0, 400));
// 找归档产生的 vote/ballot 表（attendance/votes/ballots 一键建表表名）
const info = await q(`INFO FOR DB;`);
const tables = Object.keys(info?.tables ?? info?.[0]?.tables ?? {});
const archTables = tables.filter((t) => /^mtg_arch_/.test(t));
log("archive-tables:", archTables.join(","));
for (const t of archTables) {
  if (!/^mtg_arch_[a-z0-9_]{1,54}$/.test(t)) continue;
  try {
    const rows = await q(`SELECT * FROM ${t} LIMIT 10;`);
    log(`archive-rows ${t}:`, JSON.stringify(rows).slice(0, 700));
  } catch (e) { log(`archive-rows ${t} err:`, String(e).slice(0, 120)); }
}
// 7b. 个人表决读回 archivedCounted（096 receipt-tally 网关行为）
const personalPolls = await fetch(`${PUB}/polls`, { headers: { cookie } });
const pj = await personalPolls.json();
log("personal-polls-readback:", JSON.stringify(pj).slice(0, 600));
// 7c. 闭会后回执 PDF 重读（含计入/未计入说明）
const pdf2 = await fetch(`${PUB}/polls/${encodeURIComponent(pollId)}/receipt.pdf`, { headers: { cookie } });
log("receipt-pdf-post-close:", pdf2.status);
if (pdf2.status === 200) {
  const bytes = Buffer.from(await pdf2.arrayBuffer());
  const fs2 = await import("node:fs");
  fs2.writeFileSync(`/home/ubuntu/qa-d45/roster096-receipt.pdf`, bytes);
  log("receipt-pdf-saved bytes:", String(bytes.length));
}
await db.close().catch(() => undefined);
await headed.close().catch(() => undefined);
await browser.close();
log("R096-VERIFY-DONE");
import("node:fs").then((fs) => fs.writeFileSync("/home/ubuntu/qa-d45/roster096-verify.log", out.join("\n")));
