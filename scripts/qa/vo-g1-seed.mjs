// Gate1 数据准备：查模板 sheet 结构 + 种子触发行
import { chromium } from "playwright";
const SLUG = "qa-d45-live2";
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
await page.goto(`https://l.maplayer.top/w/${SLUG}/`, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const q = async (sql, vars) => {
  const r = await db.query(sql, vars);
  return JSON.parse(JSON.stringify(r?.[0] ?? r ?? null));
};
const sheets = await q("SELECT id, template_sheet_key, table_name, label, column_defs FROM sheet WHERE workbook = workbook:76db373484de9b91;");
console.log("SHEETS:", JSON.stringify(sheets).slice(0, 1800));
// 工作簿模板键确认
const wb = await q("SELECT id, name, template, template.key AS tkey FROM workbook:76db373484de9b91;");
console.log("WB:", JSON.stringify(wb).slice(0, 400));
await db.close().catch(() => undefined);
await browser.close();
