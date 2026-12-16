// 名册回执 096 生产验证终版：完整债权人会议 lifecycle
// 关键经验：①workbook 引用必须绑 RecordId 对象不能字符串 ②sheet 表名唯一索引
// ③Turnstile 必须真实 X11 鼠标点击 checkbox（CDP/JS 点击不被信任）
import { login } from "./vo-drive.mjs";
import { chromium } from "playwright";
import { execSync } from "node:child_process";
import fs from "node:fs";

const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const ADMIN = `${BASE}/api/workspaces/${SLUG}/roster-meetings`;
const PUB = `${BASE}/api/meeting/roster`;
const out = [];
const log = (...a) => { const line = `${new Date().toISOString().slice(11, 19)} ${a.join(" ")}`; console.log(line); out.push(line); fs.writeFileSync("/home/ubuntu/qa-d45/roster096-final.log", out.join("\n")); };

// 复用已建会议与夹具（前几轮已创建）：meeting + sheet + 行 + cred2 凭证 873557
const MEETING = "roster_meeting:sujk0c43f5nf89fsu9yd";
const TABLE = "ent_roster096_mjdghm";
const PASS_LINK = "https://l.maplayer.top/meeting/roster#pass=qa-d45-live2.46tNyOR0v85fS-BDYZ393MVwYVH-I5EhN50ZKQ0uP08&check_label=%E5%90%8D%E5%86%8C%E6%A0%A1%E5%AF%B9&check_mode=suffix4";
const CODE = "873557";
const CHECK = "9902";

const { browser, page } = await login();
await page.goto(`${BASE}/w/${SLUG}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
if (!token) throw new Error("no token");
const authH = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const api = (path, opts = {}) => fetch(path, { ...opts, headers: { ...authH, ...(opts.headers ?? {}) } });
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
await db.use({ namespace: "main", database: "ws_928696fb73b3" });
const q = async (sql, vars) => {
  const r = await db.query(sql, vars ?? {}).collect();
  return JSON.parse(JSON.stringify(r?.[0] ?? null));
};

// 0. 核对会议仍 open、cred2 凭证未消费
const mrow = await q(`SELECT id, status, admission FROM type::record("roster_meeting", $m);`, { m: MEETING.split(":")[1] });
log("meeting-status:", JSON.stringify(mrow).slice(0, 200));
const room = `${ADMIN}/${encodeURIComponent(MEETING)}`;

// ── 1. CDP 真 Chrome 开门户 + xdotool 真实点击 turnstile
log("step1 portal-verify");
const b2 = await chromium.connectOverCDP("http://localhost:29229");
const ctx2 = b2.contexts()[0];
const creditor = await ctx2.newPage();
await creditor.goto(PASS_LINK, { waitUntil: "domcontentloaded" });
await creditor.waitForTimeout(6_000);
await creditor.bringToFront();
// 真实鼠标点击 checkbox（坐标按 2560x1920 最大化窗口的居中布局；多次微调重试）
let solved = false;
for (let attempt = 0; attempt < 5 && !solved; attempt++) {
  const dx = (attempt % 3) * 8 - 8;
  const dy = Math.floor(attempt / 3) * 8 - 4;
  try { execSync(`xdotool mousemove ${1105 + dx} ${690 + dy} click 1`); } catch (e) { log("xdotool err", String(e).slice(0, 60)); }
  for (let i = 0; i < 10; i++) {
    await creditor.waitForTimeout(1000);
    const n = await creditor.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0).catch(() => 0);
    if (n > 0) { solved = true; log("turnstile solved len", n, "attempt", attempt); break; }
  }
}
if (!solved) throw new Error("turnstile never solved");
const inputs = creditor.locator("form input:not([type=hidden])");
await inputs.nth(0).fill(CODE);
await inputs.nth(1).fill(CHECK);
await creditor.waitForTimeout(300);
await creditor.locator('button[type="submit"]').first().click({ timeout: 8000 });
await creditor.waitForTimeout(7_000);
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/roster096-portal.png" });
const portalText = await creditor.evaluate(() => document.body.innerText.slice(0, 300));
log("portal-after-verify:", portalText.replace(/\n/g, " | ").slice(0, 200));
const cookies = await ctx2.cookies(BASE);
const rosterCookies = cookies.filter((c) => c.name.includes("meeting-roster"));
const cookie = rosterCookies.map((c) => `${c.name}=${c.value}`).join("; ");
log("roster-cookie-count:", String(rosterCookies.length));
if (!cookie) throw new Error("no roster cookie — verify failed");

// ── 2. 等候室准入
const waitingRes = await api(`${room}/waiting`);
const { waiting } = await waitingRes.json();
log("waiting-count:", String(waiting?.length));
const admitRes = await api(`${room}/passes/${encodeURIComponent(waiting[0].id)}/admit`, {
  method: "POST", body: JSON.stringify({ generation: waiting[0].generation }),
});
log("admit-status:", admitRes.status);
await creditor.waitForTimeout(4000);
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/roster096-admitted.png" });

// ── 3. 归档配置 + 表决 + 投票改票
const archCfg = await api(`${room}/archive-config`, { method: "POST", body: JSON.stringify({ language: "zh" }) });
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
log("poll:", pollId);
const vote = async (option) => fetch(`${PUB}/polls/${encodeURIComponent(pollId)}/vote`, {
  method: "POST", headers: { "content-type": "application/json", origin: BASE, cookie },
  body: JSON.stringify({ option, requestId: crypto.randomUUID() }),
});
log("vote1-reject:", (await vote("reject")).status);
log("vote2-approve:", (await vote("approve")).status);
const pdf1 = await fetch(`${PUB}/polls/${encodeURIComponent(pollId)}/receipt.pdf`, { headers: { cookie } });
const pdf1bytes = Buffer.from(await pdf1.arrayBuffer());
log("receipt-pdf-pre-close:", pdf1.status, "bytes", pdf1bytes.length);
if (pdf1.status === 200) fs.writeFileSync("/home/ubuntu/qa-d45/roster096-receipt-preclose.pdf", pdf1bytes);

// ── 4. 闭会 + 归档
const endRes = await api(`${room}/end`, { method: "POST" });
log("end-status:", endRes.status);
await new Promise((r) => setTimeout(r, 3_000));
const archRes = await api(`${room}/archive`, { method: "POST" });
log("archive-status:", archRes.status, (await archRes.clone().text().catch(() => "")).slice(0, 200));

// ── 5. 实证收集
log("step5 evidence");
const info = await q(`INFO FOR DB;`);
const tables = Object.keys(info?.tables ?? info?.[0]?.tables ?? {});
const archTables = tables.filter((t) => /^mtg_arch_/.test(t));
log("archive-tables:", archTables.join(","));
for (const t of archTables) {
  try {
    const rows = await q(`SELECT * FROM ${t} LIMIT 10;`);
    log(`archive-rows ${t}:`, JSON.stringify(rows).slice(0, 900));
  } catch (e) { log(`archive-rows ${t} err:`, String(e).slice(0, 120)); }
}
const personalPolls = await fetch(`${PUB}/polls`, { headers: { cookie } });
const pj = await personalPolls.json();
log("personal-polls-readback:", JSON.stringify(pj).slice(0, 700));
const pdf2 = await fetch(`${PUB}/polls/${encodeURIComponent(pollId)}/receipt.pdf`, { headers: { cookie } });
log("receipt-pdf-post-close:", pdf2.status);
if (pdf2.status === 200) {
  const bytes = Buffer.from(await pdf2.arrayBuffer());
  fs.writeFileSync(`/home/ubuntu/qa-d45/roster096-receipt.pdf`, bytes);
  log("receipt-pdf-saved bytes:", String(bytes.length));
}
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/roster096-final.png" }).catch(() => undefined);
await db.close().catch(() => undefined);
await creditor.close().catch(() => undefined);
await b2.close().catch(() => undefined);
await browser.close();
log("R096-VERIFY-DONE");
