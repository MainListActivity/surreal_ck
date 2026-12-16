// Gate1 全链：种子金额异常行 → 收件箱 UI 开提醒开关 → 等投递 → 截图+查询证据
import { login } from "./vo-drive.mjs";
import fs from "node:fs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });

// 1. 种子：债权人行带审定金额>申报金额（urgent 金额异常）
const seed = await db.query(`INSERT INTO ent_76db373484de9b91_861aff515cf9a65d {
  creditor_name: "QA门验债权人-金额异常", identity_type: "统一社会信用代码", identity_number: "QA-GATE1-SEED",
  declared_amount: 100000, reviewed_amount: 200000
} RETURN id;`).catch((e) => [{ err: String(e).slice(0, 200) }]);
console.log("seed:", JSON.stringify(seed).slice(0, 300));

// 2. 打开收件箱（提醒面板）
await page.goto("https://l.maplayer.top/w/qa-d45-live2/inbox", { waitUntil: "domcontentloaded" }).catch(() => undefined);
await page.waitForTimeout(4_000);
// 若 inbox 路由不对，从首页点 提醒
if (!(await page.getByText("风险提醒", { exact: false }).count())) {
  await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5_000);
  await page.getByText("提醒", { exact: true }).first().click().catch(() => undefined);
  await page.waitForTimeout(3_000);
}
await page.screenshot({ path: "/tmp/g1-inbox-before.png" });
const inboxTexts = await page.evaluate(() => [...document.querySelectorAll("button, label, span")].map((b) => (b.textContent || "").trim()).filter((t) => t && t.length < 36).slice(0, 60));
console.log("inbox:", JSON.stringify(inboxTexts));
fs.writeFileSync("/tmp/g1-token-path", "ok");
await db.close().catch(() => undefined);
await browser.close();
