// 激活 test-kit 账号：开激活链接、设密码。node activate.mjs <activationUrl> <password>
import { chromium } from 'playwright';
const [url, password] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(url, { timeout: 30000, waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);
const pw = page.locator('input[type="password"]').first();
await pw.fill(password);
const pw2 = page.locator('input[type="password"]').nth(1);
if (await pw2.count() > 0) await pw2.fill(password);
for (const label of ['确认', '激活', '设置密码', '提交', '完成', '继续']) {
  const btn = page.locator(`button:has-text("${label}")`).first();
  if (await btn.count() > 0) { await btn.click(); break; }
}
await page.waitForTimeout(8000);
const body = await page.evaluate(() => document.body.innerText.slice(0, 400));
console.log('URL:', page.url().slice(0, 90));
console.log('BODY:', body.replace(/\n+/g, ' | ').slice(0, 300));
console.log(/auth\.maplayer\.top\/login|登录/.test(page.url() + body) ? 'VERDICT: ACTIVATED' : 'VERDICT: UNCLEAR');
await browser.close();
