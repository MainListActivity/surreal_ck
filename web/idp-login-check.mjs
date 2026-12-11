// 通用 IdP 登录探测（从 /home/ubuntu/repos/surreal-ck/web 运行）：
//   node ../reports... 不对——复制到 web/ 下运行：cp 到 web/x.tmp.mjs && cd web && node x.tmp.mjs <email> <password>
// 输出 VERDICT: LOGIN_SUCCESS | LOGIN_FAILED
import { chromium } from 'playwright';
const [email, password] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('https://l.maplayer.top/login', { timeout: 30000, waitUntil: 'domcontentloaded' });
for (let i = 0; i < 25; i++) { await page.waitForTimeout(3000); if (await page.locator('#tlf-username').count() > 0) break; }
if (!await page.locator('#tlf-username').count()) { console.log('NOFORM'); process.exit(0); }
await page.locator('#tlf-username').fill(email);
await page.locator('#tlf-password-login').fill(password);
await page.click('button:has-text("登录")');
await page.waitForTimeout(12000);
const url = page.url();
const body = await page.evaluate(() => document.body.innerText.slice(0, 500));
console.log('URL:', url.slice(0, 90));
console.log('BODY:', body.replace(/\n+/g, ' | ').slice(0, 280));
// 认证成功的判据：停在 app 域且未被弹回 auth 域（无工作区首页也算认证成功）
const errHint = /disabled|禁用|invalid|incorrect|错误|失败|denied|不存在|冻结|失效|无法登录|已被停用/i.test(body);
const onAuth = /auth\.maplayer\.top/.test(url);
console.log('VERDICT:', !onAuth && !errHint ? 'LOGIN_SUCCESS' : 'LOGIN_FAILED');
await browser.close();
