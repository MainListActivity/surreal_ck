// 紧急清理：进指定房间立即结束。ROOM_ID 必填。
import { chromium } from "playwright";
const BASE_URL = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
const EMAIL = process.env.QA_EMAIL, PASSWORD = process.env.QA_PASSWORD;
const SLUG = process.env.QA_SLUG ?? "qa-d45-live2";
const ROOM = process.env.ROOM_ID;
if (!EMAIL || !PASSWORD || !ROOM) { console.error("缺 QA_EMAIL/QA_PASSWORD/ROOM_ID"); process.exit(2); }
const log = (l) => console.log(`${new Date().toISOString()} ${l}`);
const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
try {
  const ctx = await browser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"] });
  await ctx.addInitScript(() => { window.confirm = () => true; });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/auth/login`, { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    let done = false;
    for (const frame of page.frames()) {
      const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
      if ((await input.count()) > 0) {
        await input.fill(EMAIL);
        await frame.locator('input[type="password"]').first().fill(PASSWORD);
        await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("继续")').first().click();
        done = true; break;
      }
    }
    if (done) break;
    if (Date.now() > deadline) throw new Error("登录表单未出现");
    await page.waitForTimeout(800);
  }
  await page.waitForURL((url) => url.hostname === new URL(BASE_URL).hostname, { timeout: 60_000 });
  await page.waitForTimeout(4_000);
  await page.goto(`${BASE_URL}/w/${encodeURIComponent(SLUG)}/meeting`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4_000);
  await page.locator('button:has-text("创建或加入私有大会")').first().dispatchEvent("click");
  await page.waitForTimeout(3_000);
  const idInput = page.locator('input[autocomplete="off"]').first();
  if ((await idInput.count()) === 0) throw new Error("无编号输入");
  await idInput.fill(ROOM);
  await page.locator('button:has-text("加入大会")').first().dispatchEvent("click");
  await page.waitForTimeout(10_000);
  try {
    const segments = await page.locator(".transcript ol li").evaluateAll((nodes) =>
      nodes.map((li) => ({
        speaker: li.querySelector(".meta strong")?.textContent ?? "",
        time: li.querySelector("time")?.getAttribute("datetime") ?? "",
        text: li.querySelector("p")?.textContent ?? "",
      })));
    const fs = await import("node:fs");
    fs.writeFileSync(process.env.SCRAPE_OUT ?? "/tmp/transcript-rescue.json", JSON.stringify(segments, null, 2));
    log(`SCRAPE rescued segments=${segments.length}`);
  } catch (error) { log(`SCRAPE failed ${String(error).slice(0, 120)}`); }
  const endButton = page.locator('button:has-text("结束大会"), button:has-text("结束会议")').first();
  if ((await endButton.count()) > 0) {
    await endButton.dispatchEvent("click");
    await page.waitForTimeout(4_000);
    log(`END-NOW done room=${ROOM}`);
  } else {
    const body = await page.locator("body").textContent() ?? "";
    log(`END-NOW no-end-button body=${body.trim().slice(0, 150)}`);
  }
} finally {
  await browser.close().catch(() => undefined);
}
