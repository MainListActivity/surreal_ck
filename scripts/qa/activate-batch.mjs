// 批量激活 test-kit 账号：node activate-batch.mjs <activationUrl> <email> <password>
import { chromium } from "playwright";
const [url, email, password] = process.argv.slice(2);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext()).newPage();
await page.goto(url, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(3_000);
// 激活页：两个密码框（新密码+确认）
const pwInputs = page.locator('input[type="password"]');
const n = await pwInputs.count();
if (n === 0) {
  console.log("no-password-inputs | body:", (await page.locator("body").textContent()).replace(/\s+/g, " ").slice(0, 200));
  await browser.close();
  process.exit(1);
}
await pwInputs.nth(0).fill(password);
if (n > 1) await pwInputs.nth(1).fill(password);
await page.locator('button[type="submit"], button:has-text("激活"), button:has-text("确认"), button:has-text("设置")').first().click();
await page.waitForTimeout(3_500);
const text = (await page.locator("body").textContent()).replace(/\s+/g, " ");
console.log("result:", text.slice(0, 200));
console.log(/激活成功|已激活|成功|登录|continue|sign in/i.test(text) ? "ACTIVATED" : "UNCLEAR");
await browser.close();
