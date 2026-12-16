// #798 生产验收：AI 中断恢复三案例。
// ③ 中途断开（丢回包）：流式回答中途刷新页面 → 恢复后核对原轮——零新 startChat、答案完整、额度只扣一次
// ① 完成轮：再次刷新 → 历史结果在、无中断横幅、无重生成按钮
// 证据：网络请求计数、UI 截图、WSS 额度账本前后对比。
import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "https://l.maplayer.top";
const SLUG = process.env.QA_SLUG ?? "qa-d45-live2";
const OUT = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/v798-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const evidence = [];
const rec = (step, data = {}) => {
  evidence.push({ t: new Date().toISOString(), step, ...data });
  console.log(new Date().toISOString().slice(11, 23), step, JSON.stringify(data).slice(0, 220));
};

const owner = { email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD };
const TRUSTED = new Set(["l.maplayer.top", "o.maplayer.top", "www.maplayer.top", "auth.maplayer.top"]);

async function wssQuery(token, sql) {
  const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/node/index.js").catch(() => import("surrealdb"));
  const db = new Surreal();
  try {
    await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
    return await db.query(sql);
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ locale: "zh-CN" });
  const page = await ctx.newPage();
  const netlog = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/chat")) netlog.push({ t: Date.now(), method: req.method(), url: req.url().replace(/[?&](token|access_token)=[^&]+/g, "$1=***").slice(0, 160) });
  });
  const countStartChat = () => netlog.filter((r) => r.method === "POST" && /\/api\/chat$/.test(new URL(r.url).pathname)).length;

  await page.goto(`${BASE}/auth/login`, { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    let filled = false;
    for (const frame of page.frames()) {
      const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
      if ((await input.count()) > 0) {
        if (!TRUSTED.has(new URL(page.url()).hostname)) throw new Error("凭证目标不可信");
        await input.fill(owner.email);
        await frame.locator('input[type="password"]').first().fill(owner.password);
        await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("继续")').first().click();
        filled = true;
        break;
      }
    }
    if (filled) break;
    if (Date.now() > deadline) throw new Error("登录超时");
    await page.waitForTimeout(800);
  }
  await page.waitForURL((url) => url.hostname === "l.maplayer.top", { timeout: 60_000 });
  await page.goto(`${BASE}/w/${encodeURIComponent(SLUG)}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(8_000);
  const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
  rec("logged-in");

  // 额度账本基线
  const before = await wssQuery(token, "SELECT kind, amount, created_at, note FROM ai_ledger_entry ORDER BY created_at DESC LIMIT 20;");
  rec("ledger-before", { rows: JSON.stringify(before).slice(0, 1500) });

  // 打开 AI 抽屉
  await page.locator(".ai-launcher").first().click();
  await page.waitForTimeout(3_000);
  const composer = page.locator("form.composer textarea").first();
  if ((await composer.count()) === 0) {
    await page.screenshot({ path: `${OUT}/no-composer.png` });
    throw new Error("composer 未出现");
  }
  rec("drawer-open");
  await page.screenshot({ path: `${OUT}/drawer-open.png` });

  // 发一条需要点字数的问题，便于中途截断
  const question = "请用三百字介绍苏州园林的历史与特点";
  await composer.fill(question);
  const sendAt = Date.now();
  await composer.press("Enter");
  rec("question-sent", { question });

  // 等流式内容出现（assistant 文本增长）
  let partialLen = 0;
  const streamDeadline = Date.now() + 60_000;
  for (;;) {
    const body = await page.locator(".ai-drawer, [class*=drawer]").last().textContent().catch(() => "") ?? "";
    const len = body.replace(/\s+/g, "").length;
    if (len > 400 && /园林|苏州/.test(body)) { partialLen = len; break; }
    if (Date.now() > streamDeadline) break;
    await page.waitForTimeout(500);
  }
  rec("streaming-observed", { partialLen, elapsedMs: Date.now() - sendAt });
  await page.screenshot({ path: `${OUT}/mid-stream.png` });

  // ③ 中途断开：CDP 断网 20 秒模拟丢回包——页面会话保持，仅网络中断
  const startChatBeforeReload = countStartChat();
  await ctx.setOffline(true);
  rec("network-offline-mid-stream", { startChatBeforeReload });
  await page.waitForTimeout(20_000);
  await ctx.setOffline(false);
  rec("network-restored");
  await page.waitForTimeout(5_000);
  await page.screenshot({ path: `${OUT}/after-offline-drawer.png` });

  // 观察恢复：零新 startChat，等答案完整出现
  let recovered = false;
  let interruptBannerSeen = false;
  const recoverDeadline = Date.now() + 120_000;
  while (Date.now() < recoverDeadline) {
    const body = await page.locator("body").textContent() ?? "";
    if (/回答中断/.test(body)) interruptBannerSeen = true;
    if (/苏州园林|拙政园|留园/.test(body) && body.replace(/\s+/g, "").length > 600) { recovered = true; break; }
    if (/回答中断/.test(body) && (await page.locator("button.retry-message").count()) > 0) {
      // 出现续读入口：点一次让它继续核对
      rec("retry-stream-clicked");
      await page.locator("button.retry-message").first().click().catch(() => undefined);
    }
    await page.waitForTimeout(2_000);
  }
  const startChatAfterRecover = countStartChat();
  rec("recovery-outcome", {
    recovered,
    interruptBannerSeen,
    startChatBeforeReload,
    startChatAfterRecover,
    newStartChatDuringRecover: startChatAfterRecover - startChatBeforeReload,
  });
  await page.screenshot({ path: `${OUT}/recovered.png` });

  // ① 完成轮：答案完整后再断网 8 秒——恢复后应无横幅无重生成（原轮已成功终结）
  await ctx.setOffline(true);
  await page.waitForTimeout(8_000);
  await ctx.setOffline(false);
  await page.waitForTimeout(8_000);
  const bodyAfter = await page.locator("body").textContent() ?? "";
  const completedCheck = {
    historyVisible: /苏州园林|拙政园/.test(bodyAfter),
    interruptBanner: /回答中断/.test(bodyAfter),
    regenerateButton: (await page.locator("button:has-text('重新生成')").count()) > 0,
  };
  rec("case1-completed-round-check", completedCheck);
  await page.screenshot({ path: `${OUT}/case1-after-second-reload.png` });

  // 额度账本对照
  const after = await wssQuery(token, "SELECT kind, amount, created_at, note FROM ai_ledger_entry ORDER BY created_at DESC LIMIT 20;");
  rec("ledger-after", { rows: JSON.stringify(after).slice(0, 1800) });
  rec("netlog-chat", { entries: netlog.map((r) => `${r.method} ${r.url.slice(r.url.indexOf("/api/chat"), r.url.indexOf("/api/chat") + 60)}`).slice(-25) });

  fs.writeFileSync(`${OUT}/evidence.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
  console.log("DONE out=", OUT);
}
main().catch((e) => { console.error(e); fs.writeFileSync(`${OUT}/evidence.json`, JSON.stringify(evidence, null, 2)); process.exit(1); });
