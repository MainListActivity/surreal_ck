// 096 终版 part2：cred2 已核验进会（verify 已完成），从 admit 继续走完全 lifecycle
import { login } from "./vo-drive.mjs";
import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const ADMIN = `${BASE}/api/workspaces/${SLUG}/roster-meetings`;
const MEETING = "roster_meeting:sujk0c43f5nf89fsu9yd";
const out = [];
const log = (...a) => { const line = `${new Date().toISOString().slice(11, 19)} ${a.join(" ")}`; console.log(line); out.push(line); fs.writeFileSync("/home/ubuntu/qa-d45/roster096-final.log", out.join("\n")); };

const { browser, page } = await login();
await page.goto(`${BASE}/w/${SLUG}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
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
const room = `${ADMIN}/${encodeURIComponent(MEETING)}`;

// 连真 Chrome 找债权人会话页
const b2 = await chromium.connectOverCDP("http://localhost:29229");
const ctx2 = b2.contexts()[0];
let creditor = null;
for (const p of ctx2.pages()) if (p.url().includes("/meeting/roster")) creditor = p;
if (!creditor) { // 页面被关了就用cookieless方式重开——但先确认有没有
  log("no-creditor-page — dump urls:", (await Promise.all(ctx2.pages().map((p) => p.url()))).join(" , ").slice(0, 200));
  throw new Error("creditor page missing");
}
log("creditor-page-found");
// 页面内 fetch 助手（携带浏览器自己的 roster cookie 会话）
const pub = (path, opts = {}) => creditor.evaluate(async ({ path, opts }) => {
  const r = await fetch(path, { credentials: "include", ...opts, headers: { "content-type": "application/json", ...(opts?.headers ?? {}) } });
  const text = await r.text();
  return { status: r.status, body: text.slice(0, 600), bytes: text.length };
}, { path, opts }).catch((e) => ({ status: -1, body: String(e).slice(0, 120) }));

// ── 1. 等候室 → 准入
const waitingRes = await api(`${room}/waiting`);
const wj = await waitingRes.json();
log("waiting:", waitingRes.status, JSON.stringify(wj).slice(0, 250));
const w0 = wj.waiting?.[0];
if (w0) {
  const admitRes = await api(`${room}/passes/${encodeURIComponent(w0.id)}/admit`, {
    method: "POST", body: JSON.stringify({ generation: w0.generation }),
  });
  log("admit-status:", admitRes.status, (await admitRes.clone().text().catch(() => "")).slice(0, 120));
}
await creditor.waitForTimeout(3000);
await creditor.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
await creditor.waitForTimeout(4000);
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/roster096-admitted.png" });
const admText = await creditor.evaluate(() => document.body.innerText.slice(0, 250));
log("creditor-view:", admText.replace(/\n/g, " | ").slice(0, 200));

// ── 2. 归档配置 + 表决
const archCfg = await api(`${room}/archive-config`, { method: "POST", body: JSON.stringify({ language: "zh" }) });
log("archive-config:", archCfg.status, (await archCfg.clone().text().catch(() => "")).slice(0, 200));
const pollRes = await api(`${room}/polls`, {
  method: "POST",
  body: JSON.stringify({
    title: "096验证议题", deadline: new Date(Date.now() + 600_000).toISOString(),
    options: [{ key: "approve", label: "赞成" }, { key: "reject", label: "反对" }], allowChange: true,
  }),
});
log("poll-create:", pollRes.status);
const pj0 = await pollRes.json();
const pollId = pj0.id;
log("poll:", pollId);
// ── 3. 页面内投票（reject → approve 改票）
const v1 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/vote`, { method: "POST", body: JSON.stringify({ option: "reject", requestId: crypto.randomUUID() }) });
log("vote1-reject:", v1.status, v1.body.slice(0, 120));
const v2 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/vote`, { method: "POST", body: JSON.stringify({ option: "approve", requestId: crypto.randomUUID() }) });
log("vote2-approve:", v2.status, v2.body.slice(0, 120));
const rp1 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/receipt.pdf`);
log("receipt-pre-close:", rp1.status, "bytes-textlen", rp1.bytes);

// ── 4. 闭会 + 归档
const endRes = await api(`${room}/end`, { method: "POST" });
log("end:", endRes.status, (await endRes.clone().text().catch(() => "")).slice(0, 120));
await new Promise((r) => setTimeout(r, 3_000));
const archRes = await api(`${room}/archive`, { method: "POST" });
log("archive:", archRes.status, (await archRes.clone().text().catch(() => "")).slice(0, 250));

// ── 5. 实证
log("=== evidence ===");
const info = await q(`INFO FOR DB;`);
const tables = Object.keys(info?.tables ?? info?.[0]?.tables ?? {});
const archTables = tables.filter((t) => /^mtg_arch_/.test(t));
log("archive-tables:", archTables.join(","));
for (const t of archTables) {
  try {
    const rows = await q(`SELECT * FROM ${t} LIMIT 10;`);
    log(`rows ${t}:`, JSON.stringify(rows).slice(0, 1000));
  } catch (e) { log(`rows ${t} err:`, String(e).slice(0, 100)); }
}
// 会议行归档状态
const mv = await q(`SELECT id, status, archived_at FROM type::record("roster_meeting", $m);`, { m: MEETING.split(":")[1] });
log("meeting-final:", JSON.stringify(mv).slice(0, 250));
// 个人 polls 读回（archivedCounted）
const pp = await pub(`/api/meeting/roster/polls`);
log("personal-polls:", pp.status, pp.body.slice(0, 500));
// 闭会后回执 PDF
const rp2 = await pub(`/api/meeting/roster/polls/${encodeURIComponent(pollId)}/receipt.pdf`);
log("receipt-post-close:", rp2.status, "bytes-textlen", rp2.bytes);
// 真二进制 PDF 用 cookie 直接 fetch（从页面偷 cookie 头）
const cookieHeader = await creditor.evaluate(() => document.cookie);
log("document.cookie-len:", String(cookieHeader.length));
await creditor.screenshot({ path: "/home/ubuntu/qa-d45/roster096-final.png" }).catch(() => undefined);
await db.close().catch(() => undefined);
await browser.close().catch(() => undefined);
await b2.close().catch(() => undefined);
log("R096-PART2-DONE");
