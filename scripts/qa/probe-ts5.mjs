import { chromium } from "playwright";
const link = process.argv[2];
const browser = await chromium.launch({
  headless: false,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-blink-features=AutomationControlled", "--no-first-run", "--window-position=1800,900", "--window-size=1280,720"],
});
const ctx = await browser.newContext({
  locale: "zh-CN", permissions: ["camera", "microphone"], viewport: { width: 1280, height: 720 },
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
});
const page = await ctx.newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(8000);
const nameInput = page.locator('input:visible:not([type="password"])').first();
const box = await nameInput.boundingBox();
console.log("box:", JSON.stringify(box));
if (!box) { console.log("no-input"); process.exit(1); }
// 拟人：鼠标从远处分步移动到复选框
const tx = box.x + 24, ty = box.y - 82;
await page.mouse.move(100, 600);
await page.waitForTimeout(400);
await page.mouse.move(300, 400, { steps: 12 });
await page.waitForTimeout(300);
await page.mouse.move(tx - 60, ty + 30, { steps: 10 });
await page.waitForTimeout(350);
await page.mouse.move(tx, ty, { steps: 8 });
await page.waitForTimeout(500);
await page.mouse.click(tx, ty);
console.log("clicked", Math.round(tx), Math.round(ty));
for (let i = 0; i < 25; i++) {
  await page.waitForTimeout(2000);
  const btn = page.locator('button:has-text("进入等候室")').first();
  if (await btn.isEnabled().catch(() => false)) { console.log("TURNSTILE-PASSED at", i * 2 + 2, "s"); break; }
  if (i === 24) console.log("TURNSTILE-NOT-PASSED");
}
await page.screenshot({ path: "/tmp/ts5.png" });
await browser.close();
