// 登录并采集 access token（sessionStorage oidc.access_token）。node harvest.mjs <email> <password> <outfile>
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
const [email, password, outfile] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('https://l.maplayer.top/login', { timeout: 30000, waitUntil: 'domcontentloaded' });
for (let i = 0; i < 25; i++) { await page.waitForTimeout(3000); if (await page.locator('#tlf-username').count() > 0) break; }
await page.locator('#tlf-username').fill(email);
await page.locator('#tlf-password-login').fill(password);
await page.click('button:has-text("登录")');
await page.waitForTimeout(15000);
const token = await page.evaluate(() => sessionStorage.getItem('oidc.access_token'));
if (!token) { console.log('NO_TOKEN', page.url()); process.exit(1); }
writeFileSync(outfile, token);
console.log('TOKEN_HARVESTED len=' + token.length, 'url:', page.url().slice(0, 60));
await browser.close();
