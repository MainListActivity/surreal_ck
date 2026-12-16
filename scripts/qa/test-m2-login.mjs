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
      await input.fill(process.env.QA_MEMBER2_EMAIL);
      await frame.locator('input[type="password"]').first().fill(process.env.QA_MEMBER2_PASSWORD);
      await frame.locator('button[type="submit"]').first().click();
      ok = true; break;
    }
  }
  if (ok) break;
  if (Date.now() > deadline) { console.log("LOGIN-TIMEOUT"); process.exit(1); }
  await page.waitForTimeout(700);
}
try {
  await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 30_000 });
  console.log("LOGIN-OK");
} catch { console.log("LOGIN-FAIL", page.url().slice(0, 80)); }
await browser.close();
