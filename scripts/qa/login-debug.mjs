import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN" })).newPage();
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8000);
await page.screenshot({ path: "/tmp/login-debug.png", fullPage: true });
console.log("url:", page.url());
console.log("frames:", page.frames().length);
for (const f of page.frames()) {
  const inputs = await f.locator("input").count().catch(() => -1);
  console.log("frame", f.url().slice(0, 80), "inputs:", inputs);
}
await browser.close();
