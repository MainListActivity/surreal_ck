// Gate3: qa-probe 链深守卫对照实测（经内部投递口，生产真实链路）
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
const key = "ve_3e76e3ceea1f1c91beed391b";
const post = async (body) => {
  const r = await fetch(`https://l.maplayer.top/api/internal/workspaces/qa-d45-live2/employees/${key}/triggers`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const idem = () => `g3-${crypto.randomUUID()}`;
// 对照：chainDepth 0 应 completed
const control = await post({ idempotencyKey: idem(), chainDepth: 0, payloadRef: "gate3-control" });
console.log("CONTROL depth0:", control.status, JSON.stringify(control.json));
await new Promise((r) => setTimeout(r, 4_000));
// 守卫：chainDepth 99 超上限 8 应 failed + chain-depth-exceeded
const guard = await post({ idempotencyKey: idem(), chainDepth: 99, payloadRef: "gate3-loop-guard" });
console.log("GUARD depth99:", guard.status, JSON.stringify(guard.json));
// 边界：chainDepth 8（等于上限）应 accepted
const edge = await post({ idempotencyKey: idem(), chainDepth: 8, payloadRef: "gate3-edge" });
console.log("EDGE depth8:", edge.status, JSON.stringify(edge.json));
await browser.close();
