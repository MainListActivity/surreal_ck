// #798 补证：捕获真实 runId，探 recover 在成功终态下的响应码（应 chat-run-not-running=只许核对）。
import { chromium } from "playwright";
const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const owner = { email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD };
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN" });
const page = await ctx.newPage();
let runId = "";
page.on("response", async (res) => {
  try {
    const u = new URL(res.url());
    if (u.pathname === "/api/chat" && res.request().method() === "POST" && res.status() === 200) {
      const body = await res.json().catch(() => null);
      if (body?.runId) runId = body.runId;
    }
  } catch { /* 忽略 */ }
});
await page.goto(`${BASE}/auth/login`, { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
for (;;) {
  let filled = false;
  for (const frame of page.frames()) {
    const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
    if ((await input.count()) > 0) {
      await input.fill(owner.email);
      await frame.locator('input[type="password"]').first().fill(owner.password);
      await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("继续")').first().click();
      filled = true; break;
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
await page.locator(".ai-launcher").first().click();
await page.waitForTimeout(3_000);
const composer = page.locator("form.composer textarea").first();
await composer.fill("用一个词回答：苏州的别称是什么");
await composer.press("Enter");
console.log("question-sent");
// 等完成
const doneDeadline = Date.now() + 90_000;
for (;;) {
  const body = await page.locator("body").textContent() ?? "";
  if (/姑苏|吴/.test(body) && runId) break;
  if (Date.now() > doneDeadline) break;
  await page.waitForTimeout(1_500);
}
console.log("runId-captured:", runId || "(none)");
await page.waitForTimeout(6_000);
if (runId) {
  const res = await fetch(`${BASE}/api/chat/runs/${encodeURIComponent(runId)}/recover`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  console.log("recover-success-terminal:", res.status, (await res.text()).slice(0, 300));
}
await browser.close();
