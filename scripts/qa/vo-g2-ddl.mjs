// Gate2 DDL 实测：RECORD access 会话（participant）尝试 DDL 应被拒；对照 DML
import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext()).newPage();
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
// participant 成员进同一 workspace——其 token ac=participant（RECORD access）
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
// 确认 token 身份
try {
  const who = await db.query("RETURN fn::current_user();");
  console.log("WHOAMI:", JSON.stringify(who).slice(0, 300));
} catch (e) { console.log("whoami err:", String(e).slice(0, 150)); }
// DDL 尝试
for (const [label, sql] of [
  ["DEFINE TABLE", "DEFINE TABLE qa_ddl_probe SCHEMAFULL;"],
  ["DEFINE FIELD", "DEFINE FIELD qa_probe ON TABLE office_message TYPE string;"],
  ["REMOVE TABLE", "REMOVE TABLE office_message;"],
]) {
  try {
    const r = await db.query(sql);
    console.log(label, "→ 未被拒（异常!）:", JSON.stringify(r).slice(0, 120));
  } catch (e) {
    console.log(label, "→ 拒绝:", String(e).slice(0, 200));
  }
}
await db.close().catch(() => undefined);
await browser.close();
