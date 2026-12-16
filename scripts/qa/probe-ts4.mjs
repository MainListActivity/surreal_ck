import { chromium } from "playwright";
const link = process.argv[2];
const browser = await chromium.launch({
  headless: true,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-blink-features=AutomationControlled"],
});
const page = await (await browser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"], viewport: { width: 1280, height: 720 } })).newPage();
await page.goto(link, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(7000);
const nameInput = page.locator('input:visible:not([type="password"])').first();
const box = await nameInput.boundingBox();
console.log("name-input-box:", JSON.stringify(box));
if (box) {
  // 复选框在输入框左对齐上方约 80px、右移 24px（1280x720 视口实测布局）
  const x = box.x + 24, y = box.y - 82;
  await page.mouse.click(x, y);
  console.log("clicked-at", Math.round(x), Math.round(y));
}
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(2000);
  const btn = page.locator('button:has-text("进入等候室")').first();
  if (await btn.isEnabled().catch(() => false)) { console.log("TURNSTILE-PASSED at", i * 2, "s"); break; }
  if (i === 9) {
    // 中途再补点一次（位置可能微偏）
    if (box) { await page.mouse.click(box.x + 24, box.y - 84); console.log("reclick"); }
  }
  if (i === 19) console.log("TURNSTILE-NOT-PASSED");
}
await page.screenshot({ path: "/tmp/ts4.png" });
await browser.close();
