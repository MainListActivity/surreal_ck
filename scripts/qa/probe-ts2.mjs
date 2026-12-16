import { chromium } from "playwright";
const link = process.argv[2];
const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-blink-features=AutomationControlled"] });
const page = await (await browser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"] })).newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7000);
const frame = page.frames().find((f) => f.url().includes("challenges.cloudflare.com"));
if (!frame) { console.log("no-ts-frame"); process.exit(1); }
console.log("frame-found");
try {
  const body = await frame.locator("body").innerHTML({ timeout: 5000 });
  console.log("frame-body:", body.slice(0, 600));
} catch (e) { console.log("frame-read-err:", String(e).slice(0, 150)); }
try {
  const cb = frame.locator('input[type="checkbox"]').first();
  console.log("checkbox-count:", await cb.count());
  if ((await cb.count()) > 0) {
    await cb.click({ force: true, timeout: 5000 });
    console.log("checkbox-clicked");
  } else {
    // 试 label / span
    const lbl = frame.locator("label").first();
    console.log("label-count:", await lbl.count());
    if ((await lbl.count()) > 0) { await lbl.click({ force: true, timeout: 5000 }); console.log("label-clicked"); }
  }
} catch (e) { console.log("click-err:", String(e).slice(0, 200)); }
await page.waitForTimeout(6000);
const btn = page.locator('button:has-text("进入等候室")').first();
console.log("btn-enabled:", await btn.isEnabled().catch(() => "err"));
await page.screenshot({ path: "/tmp/ts2.png" });
await browser.close();
