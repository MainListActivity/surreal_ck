// Gate1: 办公室收件箱开提醒开关 → 等触发投递 → 证据采集
import { login } from "./vo-drive.mjs";
import fs from "node:fs";
const { browser, page } = await login();
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/surrealdb.server.mjs");
const db = new Surreal();
await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
const q = async (sql) => {
  try { const r = await db.query(sql); return JSON.parse(JSON.stringify(r?.[0] ?? r ?? null)); }
  catch (e) { return { error: String(e).slice(0, 200) }; }
};

// 进办公室
await page.getByText("办公室", { exact: true }).first().click();
await page.waitForTimeout(6_000);
await page.screenshot({ path: "/tmp/g1-office.png" });
// 找「每日提醒设置」区
const before = await q("SELECT id, risk_reminders_enabled FROM workbook:76db373484de9b91;");
console.log("wb-before:", JSON.stringify(before));
// 点击设置里的开关：先展开「每日提醒设置」（若是 details/折叠）
const settingsText = page.getByText("每日提醒设置", { exact: false }).first();
if (await settingsText.count()) {
  await settingsText.click().catch(() => undefined);
  await page.waitForTimeout(1_200);
}
await page.screenshot({ path: "/tmp/g1-settings-open.png" });
// 找破产债权管理台账旁的 switch/checkbox
const toggled = await page.evaluate(() => {
  const rows = [...document.querySelectorAll("*")].filter((el) => el.textContent?.includes("破产债权管理台账") && el.children.length < 12 && el.querySelector("input[type='checkbox'], [role='switch'], button"));
  for (const row of rows) {
    const input = row.querySelector("input[type='checkbox']");
    if (input) { input.click(); return { clicked: "checkbox", checked: input.checked }; }
    const sw = row.querySelector("[role='switch'], button");
    if (sw) { sw.click(); return { clicked: "switch" }; }
  }
  return { clicked: null };
});
console.log("toggle:", JSON.stringify(toggled));
await page.waitForTimeout(2_500);
const after = await q("SELECT id, risk_reminders_enabled FROM workbook:76db373484de9b91;");
console.log("wb-after:", JSON.stringify(after));
await page.screenshot({ path: "/tmp/g1-toggle-on.png" });
fs.writeFileSync("/tmp/g1-toggle-done", JSON.stringify({ before, after, toggled }));
await db.close().catch(() => undefined);
await browser.close();
