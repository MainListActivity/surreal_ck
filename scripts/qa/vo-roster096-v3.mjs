// 096 终版 v3：全新会议完整 lifecycle —— 全部经验已固化
// verify(真Chrome+xdotool点击turnstile) → admit → archive-config → poll →
// vote(带X-Roster-Meeting+X-Roster-Pass-Slot头,reject→approve改票) → end → archive → 实证
import { login } from "./vo-drive.mjs";
import { chromium } from "playwright";
import { execSync } from "node:child_process";
import fs from "node:fs";

const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const ADMIN = `${BASE}/api/workspaces/${SLUG}/roster-meetings`;
const out = [];
const log = (...a) => { const line = `${new Date().toISOString().slice(11, 19)} ${a.join(" ")}`; console.log(line); out.push(line); fs.writeFileSync("/home/ubuntu/qa-d45/roster096-v3.log", out.join("\n")); };

const { browser, page } = await login();
await page.goto(`${BASE}/w/${SLUG}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const authH = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { ...authH, ...(opts.headers ?? {}) } });
  return r;
};
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
await db.use({ namespace: "main", database: "ws_928696fb73b3" });
const q = async (sql, vars) => {
  const r = await db.query(sql, vars ?? {}).collect();
  return JSON.parse(JSON.stringify(r?.[0] ?? null));
};

// ── 1. 新夹具（全新表名绕过唯一索引）
const ts = Date.now().toString(36).slice(-6);
const TN = `ent_r096v3_${ts}`;
log("step1 fixture:", TN);
await db.query(`DEFINE TABLE IF NOT EXISTS ${TN} SCHEMALESS;`).collect();
const wbRows = await db.query(`SELECT id FROM workbook LIMIT 1;`).collect();
const wbId = wbRows?.[0]?.[0]?.id;
const sheetKey = `sheet:r096v3_${ts}`;
await db.query(`CREATE type::record("sheet", "r096v3_${ts}") CONTENT {
  workbook: $wb, label: "096名册v3", table_name: $tn,
  column_defs: [ { key: "name", field_type: "text" }, { key: "check_value", field_type: "text" }, { key: "voting_weight", field_type: "decimal" }, { key: "amount", field_type: "number" } ] };`,
  { wb: wbId, tn: TN }).collect();
await db.query(`CREATE type::record($tn, "cred1") CONTENT { name: "096债权人甲", check_value: "ID9901", voting_weight: 100dec, amount: 400000 };
                CREATE type::record($tn, "cred2") CONTENT { name: "096债权人乙", check_value: "ID9902", voting_weight: 200dec, amount: 200000 };`,
  { tn: TN }).collect();
log("fixture ok");

// ── 2. 建会+开始+签发 cred2 凭证
const createRes = await api(ADMIN, { method: "POST", body: JSON.stringify({
  title: `096回执验证会v3-${ts}`, scheduled_at: new Date().toISOString(),
  sheet_id: sheetKey, display_field: "name", check_field: "check_value",
  check_mode: "suffix4", admission: "waiting",
})});
log("create:", createRes.status);
if (createRes.status !== 201) { console.log(await createRes.text()); throw new Error("create"); }
const { id: meetingId } = await createRes.json();
log("meeting:", meetingId);
const room = `${ADMIN}/${encodeURIComponent(meetingId)}`;
log("start:", (await api(`${room}/start`, { method: "POST" })).status);
const passRes = await api(`${room}/passes`, { method: "POST", body: JSON.stringify({ row_ids: [`${TN}:cred2`] }) });
const csv = await passRes.text();
const csvLine = csv.trim().split(/\r?\n/)[1];
const code = csvLine.split(",")[1];
const link = csvLine.split(",")[2];
const pass = new URLSearchParams(new URL(link).hash.slice(1)).get("pass");
log("pass issued, code:", code, "link-tail:", link.slice(-60));

// ── 3. 真 Chrome 门户核验（xdotool 点 turnstile）
const b2 = await chromium.connectOverCDP("http://localhost:29229");
const ctx2 = b2.contexts()[0];
const creditor = await ctx2.newPage();
await creditor.goto(link, { waitUntil: "domcontentloaded" });
await creditor.waitForTimeout(6_000);
await creditor.bringToFront();
let solved = false;
for (let attempt = 0; attempt < 5 && !solved; attempt++) {
  execSync(`xdotool mousemove ${1105 + (attempt % 3) * 10 - 10} ${690 + Math.floor(attempt / 3) * 8 - 4} click 1`);
  for (let i = 0; i < 10; i++) {
    await creditor.waitForTimeout(1000);
    const n = await creditor.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0).catch(() => 0);
    if (n > 0) { solved = true; log("turnstile len", n, "attempt", attempt); break; }
  }
}
if (!solved) throw new Error("turnstile");
const inputs = creditor.locator("form input:not([type=hidden])");
await inputs.nth(0).fill(code);
await inputs.nth(1).fill("9902");
await creditor.waitForTimeout(300);
await creditor.evaluate(() => {
  const btns = [...document.querySelectorAll("form button, button")].filter((x) => !/客服|Support/i.test(x.innerText));
  (btns.find((x) => /核验|参会|join|Verify/i.test(x.innerText)) ?? btns[0])?.click();
});
await creditor.waitForTimeout(7_000);
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/r096v3-portal.png" });
const ptext = await creditor.evaluate(() => document.body.innerText.slice(0, 300));
log("portal:", ptext.replace(/\n/g, " | ").slice(0, 180));
// slot：从邀请 storage 读
const slot = await creditor.evaluate(() => {
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    if (k?.includes("roster-meeting-invitation")) {
      try { return JSON.parse(sessionStorage.getItem(k)).slot; } catch { }
    }
  }
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.includes("roster-meeting-invitation")) {
      try { return JSON.parse(localStorage.getItem(k)).slot; } catch { }
    }
  }
  return null;
});
log("slot:", slot);

// ── 4. admit
const wj = await (await api(`${room}/waiting`)).json();
log("waiting:", JSON.stringify(wj).slice(0, 200));
const w0 = wj.waiting?.[0];
log("admit:", (await api(`${room}/passes/${encodeURIComponent(w0.id)}/admit`, { method: "POST", body: JSON.stringify({ generation: w0.generation }) })).status);
await creditor.waitForTimeout(3000);

// ── 5. archive-config + poll + 页面内带 header 投票
log("archive-config:", (await api(`${room}/archive-config`, { method: "POST", body: JSON.stringify({ language: "zh" }) })).status);
const pollRes = await api(`${room}/polls`, { method: "POST", body: JSON.stringify({
  title: "096验证议题v3", deadline: new Date(Date.now() + 600_000).toISOString(),
  options: [{ key: "approve", label: "赞成" }, { key: "reject", label: "反对" }], allowChange: true,
})});
const { id: pollId } = await pollRes.json();
log("poll:", pollRes.status, pollId);
const pub = (path, opts = {}) => creditor.evaluate(async ({ path, opts }) => {
  const r = await fetch(path, { credentials: "include", cache: "no-store", ...opts,
    headers: { "content-type": "application/json", ...(opts?.headers ?? {}) } });
  const ct = r.headers.get("content-type") ?? "";
  if (ct.includes("pdf") || ct.includes("octet")) {
    const buf = await r.arrayBuffer();
    return { status: r.status, bytes: buf.byteLength, b64: btoa(String.fromCharCode(...new Uint8Array(buf.slice(0, 4000)))) };
  }
  return { status: r.status, body: (await r.text()).slice(0, 700) };
}, { path, opts }).catch((e) => ({ status: -1, body: String(e).slice(0, 100) }));
const mh = encodeURIComponent(meetingId);
const vh = { "X-Roster-Meeting": mh, "X-Roster-Pass-Slot": slot ?? "" };
const v1 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/vote`, { method: "POST", headers: vh, body: JSON.stringify({ option: "reject", requestId: crypto.randomUUID() }) });
log("vote1-reject:", v1.status, (v1.body ?? "").slice(0, 150));
const v2 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/vote`, { method: "POST", headers: vh, body: JSON.stringify({ option: "approve", requestId: crypto.randomUUID() }) });
log("vote2-approve:", v2.status, (v2.body ?? "").slice(0, 150));
const rp1 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/receipt.pdf`, { headers: vh });
log("receipt-pre:", rp1.status, "bytes", rp1.bytes);
if (rp1.b64) fs.writeFileSync("/home/ubuntu/qa-d45/r096v3-receipt-pre.pdf", Buffer.from(rp1.b64, "base64"));
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/r096v3-voted.png" });

// ── 6. end + archive
log("end:", (await api(`${room}/end`, { method: "POST" })).status);
await new Promise((r) => setTimeout(r, 3000));
const ar = await api(`${room}/archive`, { method: "POST" });
log("archive:", ar.status, (await ar.clone().text().catch(() => "")).slice(0, 200));

// ── 7. 实证
log("=== evidence ===");
const info = await q(`INFO FOR DB;`);
const tables = Object.keys(info?.tables ?? info?.[0]?.tables ?? {});
const archTables = tables.filter((t) => t.startsWith("mtg_arch_") && t !== "mtg_arch_0252fa77e09bdf81" && t !== "mtg_arch_333bb462f26a1876" && t !== "mtg_arch_f17081459ab62a3f");
log("new-archive-tables:", archTables.join(","));
for (const t of archTables) {
  const rows = await q(`SELECT * FROM ${t} LIMIT 10;`).catch((e) => `ERR ${String(e).slice(0, 80)}`);
  log(`rows ${t}:`, JSON.stringify(rows).slice(0, 1100));
}
const pp = await pub(`/api/meeting/roster/polls`, { headers: vh });
log("personal-polls:", pp.status, (pp.body ?? "").slice(0, 600));
const rp2 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/receipt.pdf`, { headers: vh });
log("receipt-post:", rp2.status, "bytes", rp2.bytes);
if (rp2.b64) fs.writeFileSync("/home/ubuntu/qa-d45/r096v3-receipt-post.pdf", Buffer.from(rp2.b64, "base64"));
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/r096v3-final.png" }).catch(() => undefined);
await db.close().catch(() => undefined);
await browser.close().catch(() => undefined);
await b2.close().catch(() => undefined);
log("R096-V3-DONE");
