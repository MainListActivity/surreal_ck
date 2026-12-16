// test-kit purge 生产读回验证：被清主体登录后看不到任何工作区。
// 步骤：登录 → 进入应用 → 抓取工作区列表 UI 状态 + 会话密钥诊断 → 证据落盘。
import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "https://l.maplayer.top";
const OUT = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/purge-readback-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const evidence = [];
const rec = (step, data) => {
  evidence.push({ t: new Date().toISOString(), step, ...data });
  console.log(new Date().toISOString().slice(11, 23), step, JSON.stringify(data).slice(0, 300));
};

const cred = { email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD };
if (!cred.email) { console.error("缺凭证"); process.exit(2); }

const TRUSTED = new Set(["l.maplayer.top", "o.maplayer.top", "www.maplayer.top", "auth.maplayer.top"]);
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "zh-CN" });
const page = await ctx.newPage();
try {
  await page.goto(`${BASE}/auth/login`, { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    let filled = false;
    for (const frame of page.frames()) {
      const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
      if ((await input.count()) > 0) {
        if (!TRUSTED.has(new URL(page.url()).hostname) || !TRUSTED.has(new URL(frame.url()).hostname)) throw new Error("凭证目标不可信");
        await input.fill(cred.email);
        await frame.locator('input[type="password"]').first().fill(cred.password);
        await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("Sign in"), button:has-text("继续")').first().click();
        filled = true;
        break;
      }
    }
    if (filled) break;
    if (Date.now() > deadline) throw new Error("登录超时");
    await page.waitForTimeout(800);
  }
  await page.waitForURL((url) => url.hostname === "l.maplayer.top", { timeout: 60_000 });
  rec("login-ok", { url: page.url() });
  // 等应用加载工作区列表
  await page.waitForTimeout(10_000);
  await page.screenshot({ path: `${OUT}/after-login.png`, fullPage: true });
  // 抓页面文本诊断工作区列表状态
  const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 3000));
  rec("body-text", { text: bodyText });
  // 找工作区链接/卡片
  const wsLinks = await page.evaluate(() => {
    const links = [...document.querySelectorAll('a[href*="/w/"]')].map((a) => a.getAttribute("href"));
    return links;
  });
  rec("workspace-links", { count: wsLinks.length, links: wsLinks.slice(0, 10) });
  // 尝试访问一个已知 slug（如果传入）看是否被拒
  if (process.env.QA_PROBE_SLUG) {
    await page.goto(`${BASE}/w/${encodeURIComponent(process.env.QA_PROBE_SLUG)}/`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(8_000);
    await page.screenshot({ path: `${OUT}/probe-slug.png`, fullPage: true });
    const t2 = await page.evaluate(() => document.body.innerText.slice(0, 2000));
    rec("probe-slug-text", { slug: process.env.QA_PROBE_SLUG, text: t2 });
  }
  rec("done", {});
} finally {
  fs.writeFileSync(`${OUT}/evidence.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
}
