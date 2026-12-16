// #797 生产验收：saveId 幂等保存。
// 步骤：登录取 token → T1 首存 → T2 同键同内容重放 → 库内行数核对（WSS 直查）
//      → T3 同键改内容（应拒）→ T4 另一主体查不到（save-status exists:false）
// 证据：每步请求/响应原文+时间戳落盘。
import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "https://l.maplayer.top";
const API = "https://l.maplayer.top";
const SLUG = process.env.QA_SLUG ?? "qa-d45-live2";
const OUT = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/v797-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const evidence = [];
const rec = (step, data) => {
  evidence.push({ t: new Date().toISOString(), step, ...data });
  console.log(new Date().toISOString().slice(11, 23), step, JSON.stringify(data).slice(0, 200));
};

const owner = { email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD };
const member = { email: process.env.QA2_EMAIL, password: process.env.QA2_PASSWORD };
if (!owner.email || !member.email) { console.error("缺凭证"); process.exit(2); }

const TRUSTED = new Set(["l.maplayer.top", "o.maplayer.top", "www.maplayer.top", "auth.maplayer.top"]);
async function loginAndGrabToken(cred, tag) {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ locale: "zh-CN" });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/auth/login`, { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    let filled = false;
    for (const frame of page.frames()) {
      const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
      if ((await input.count()) > 0) {
        if (!TRUSTED.has(new URL(page.url()).hostname) || !TRUSTED.has(new URL(frame.url()).hostname)) throw new Error("凭证目标不可信");
        await input.fill(cred.email);
        await frame.locator('input[type="password"]').first().fill(cred.password);
        await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("Sign in"), button:has-text("继续")').first().click();
        filled = true;
        break;
      }
    }
    if (filled) break;
    if (Date.now() > deadline) throw new Error(`${tag} 登录超时`);
    await page.waitForTimeout(800);
  }
  await page.waitForURL((url) => url.hostname === "l.maplayer.top", { timeout: 60_000 });
  // 进工作区让 scope exchange 发生
  await page.goto(`${BASE}/w/${encodeURIComponent(SLUG)}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(8_000);
  const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
  const keys = await page.evaluate(() => Object.keys(window.sessionStorage));
  await page.screenshot({ path: `${OUT}/${tag}-workspace.png` });
  await browser.close();
  if (!token) throw new Error(`${tag} 未取到 token keys=${keys.join(",")}`);
  rec(`${tag}-token-acquired`, { len: token.length });
  return token;
}

async function postSave(token, saveId, sessionId, contentTag) {
  const body = {
    sessionId,
    saveId,
    draft: {
      resourceType: "generic_note",
      title: `797验收-${contentTag}`,
      summary: `797幂等验收摘要 ${contentTag}`,
      evidence: [{ text: `证据文本 ${contentTag} ${Date.now()}`, capturedAt: new Date().toISOString(), order: 0 }],
      tags: ["qa-797"],
    },
  };
  const started = new Date().toISOString();
  const res = await fetch(`${API}/api/resources/research/save`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text.slice(0, 2000), started };
}

async function getSaveStatus(token, saveId, sessionId) {
  const res = await fetch(`${API}/api/resources/research/save-status?saveId=${encodeURIComponent(saveId)}&sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: (await res.text()).slice(0, 400) };
}

async function countRows(token) {
  // WSS 直查库：resource_item 中带 qa-797 tag 的行数
  const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/node/index.js").catch(() => import("surrealdb"));
  const db = new Surreal();
  try {
    await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
    // token 已带 ns/db 绑定；直接查
    const rows = await db.query("SELECT id, title FROM resource_item WHERE tags CONTAINS 'qa-797';").catch((e) => [{ error: String(e).slice(0, 200) }]);
    return rows;
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function main() {
  const ownerToken = await loginAndGrabToken(owner, "owner");
  const memberToken = await loginAndGrabToken(member, "member");
  const saveId = `qa797${Date.now().toString(36)}`;
  // 先经 WSS 直建行：研究会话必须真实存在且 status=open（schema 要求 query/resource_type/status）
  const sessionKey = `qa${Date.now().toString(36)}`;
  const sessionId = `research_session:${sessionKey}`;
  {
    const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/node/index.js").catch(() => import("surrealdb"));
    const db = new Surreal();
    await db.connect("wss://data.maplayer.top/rpc", { authentication: ownerToken });
    const created = await db.query(
      "CREATE type::record('research_session', $key) CONTENT { query: '797验收会话', resource_type: 'generic_note', status: 'open' };",
      { key: sessionKey },
    ).catch((e) => [{ createError: String(e).slice(0, 300) }]);
    rec("session-create", { result: JSON.stringify(created).slice(0, 500) });
    await db.close().catch(() => undefined);
  }
  rec("test-params", { saveId, sessionId });

  // K1 幂等重放：完全相同的 body 发两次——两次都应 done 且同 resourceId，库内恰好一行
  const key1 = `${saveId}-a`;
  const bodyFixed = {
    sessionId,
    saveId: key1,
    draft: {
      resourceType: "generic_note",
      title: "797验收-fixed",
      summary: "797幂等验收摘要 fixed",
      evidence: [{ text: "证据文本 fixed 恒定", capturedAt: "2026-12-12T02:00:00.000Z", order: 0 }],
      tags: ["qa-797"],
    },
  };
  async function postFixed() {
    const started = new Date().toISOString();
    const res = await fetch(`${API}/api/resources/research/save`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify(bodyFixed),
    });
    return { status: res.status, body: (await res.text()).slice(0, 2000), started };
  }
  const r1 = await postFixed();
  rec("T1-save-first", r1);
  const r2 = await postFixed();
  rec("T2-save-exact-replay", r2);

  // 库内行数核对（qa-797 tag 应恰好一行）
  const rows = await countRows(ownerToken);
  rec("T3-row-count-after-replay", { rows: JSON.stringify(rows).slice(0, 800) });

  // K2 同键改内容：先存 v1 再存 v2——第二次必须被拒
  const key2 = `${saveId}-b`;
  const t3a = await postSave(ownerToken, key2, sessionId, "v1");
  rec("T4a-key2-v1-first", t3a);
  const t3b = await postSave(ownerToken, key2, sessionId, "v2-CHANGED");
  rec("T4b-key2-v2-changed-must-reject", t3b);

  // T4 归因可见性
  const s1 = await getSaveStatus(ownerToken, key1, sessionId);
  rec("T5a-owner-save-status", s1);
  const s2 = await getSaveStatus(memberToken, key1, sessionId);
  rec("T5b-member-save-status", s2);

  fs.writeFileSync(`${OUT}/evidence.json`, JSON.stringify(evidence, null, 2));
  console.log("DONE out=", OUT);
}
main().catch((e) => { console.error(e); fs.writeFileSync(`${OUT}/evidence.json`, JSON.stringify(evidence, null, 2)); process.exit(1); });
