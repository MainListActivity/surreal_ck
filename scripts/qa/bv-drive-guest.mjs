// 手动驱动访客：等 turnstile token → 填名 → 进等候室 → 入会后开媒体
import { chromium } from "playwright";
const port = process.argv[2];
const name = process.argv[3] ?? "Budget Probe";
if (!port) { console.log("usage: port [name]"); process.exit(1); }
const b = await chromium.connectOverCDP(`http://localhost:${port}`);
let page = null;
for (const c of b.contexts()) for (const p of c.pages()) if (p.url().includes("meeting")) page = p;
if (!page) { console.log("no-meeting-page"); process.exit(1); }
for (let i = 0; i < 90; i++) {
  const t = await page.evaluate(() => document.querySelector('input[name="cf-turnstile-response"]')?.value?.length ?? 0).catch(() => 0);
  if (t > 0) { console.log(`port${port} token at +${i}s`); break; }
  await page.waitForTimeout(1_000);
}
await page.evaluate((n) => {
  const inputs = [...document.querySelectorAll("form input")].filter((el) => el.type !== "password" && el.type !== "hidden");
  if (inputs.length) {
    inputs[0].focus();
    inputs[0].value = n;
    inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
  }
}, name).catch(() => undefined);
await page.waitForTimeout(400);
const btn = page.locator('button[type="submit"]').first();
if ((await btn.count()) > 0) {
  const disabled = await btn.isDisabled().catch(() => true);
  console.log(`port${port} submit disabled=${disabled}`);
  if (!disabled) await btn.click();
}
for (let i = 0; i < 60; i++) {
  const state = await page.evaluate(() => /joined the meeting|已加入/.test(document.body.innerText) ? "joined" : /waiting|等候/.test(document.body.innerText) ? "waiting" : "other").catch(() => "err");
  if (state === "joined") { console.log(`port${port} JOINED`); break; }
  if (i % 10 === 0) console.log(`port${port} state=${state}`);
  await page.waitForTimeout(1_000);
}
// 开媒体
for (const label of ["Unmute microphone", "开启麦克风"]) {
  const bb = page.locator(`button:has-text("${label}")`).first();
  if ((await bb.count()) > 0) { await bb.click(); console.log(`port${port} mic-on`); break; }
}
await page.waitForTimeout(800);
for (const label of ["Turn on camera", "开启摄像头"]) {
  const bb = page.locator(`button:has-text("${label}")`).first();
  if ((await bb.count()) > 0) { await bb.click(); console.log(`port${port} camera-on`); break; }
}
await b.close();
