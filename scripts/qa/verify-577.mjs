// #577 /en 业务页面中文残留核查：登录后 en 界面访三个业务页，提取可见文本找 CJK
// 用户数据（工作区名/记录内容）不计残留——输出带上下文供判断
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/i18n-577/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const CJK = /[一-鿿]/;
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ locale: "en-US", viewport: { width: 1400, height: 900 } });
await ctx.addCookies([{ name: "mp_lang", value: "en", domain: "l.maplayer.top", path: "/" }]);
const page = await ctx.newPage();
await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
const deadline = Date.now() + 90_000;
for (;;) {
  let ok = false;
  for (const frame of page.frames()) {
    const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
    if ((await input.count()) > 0) {
      await input.fill(process.env.QA_EMAIL);
      await frame.locator('input[type="password"]').first().fill(process.env.QA_PASSWORD);
      await frame.locator('button[type="submit"]').first().click();
      ok = true; break;
    }
  }
  if (ok) break;
  if (Date.now() > deadline) throw new Error("login timeout");
  await page.waitForTimeout(700);
}
await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
await page.waitForTimeout(4_000);

// 切英文界面：试 /en 路由
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
const urlAfterEn = page.url();
log("en-url:", urlAfterEn);
await page.screenshot({ path: `${OUT}/40-en-home.png` });

async function scanPage(tag) {
  const findings = await page.evaluate(() => {
    const CJKR = /[一-鿿]/;
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.textContent ?? "").trim();
      if (!text || !CJKR.test(text)) continue;
      const el = node.parentElement;
      if (!el || el.closest("script,style")) continue;
      // 记录链路便于判断 UI 或用户数据
      const cls = (el.className ?? "").toString().slice(0, 60);
      out.push({ text: text.slice(0, 50), cls });
    }
    return out.slice(0, 40);
  });
  log(tag, "cjk-nodes:", findings.length);
  return findings;
}

const pages = [
  ["home", "https://l.maplayer.top/w/qa-d45-live2/"],
  ["workbook", "https://l.maplayer.top/w/qa-d45-live2/wb/workbook%3A6d4de6cf8f8f598a"],
  ["meeting", "https://l.maplayer.top/w/qa-d45-live2/meeting"],
];
const report = {};
for (const [tag, url] of pages) {
  await page.goto(url, { waitUntil: "domcontentloaded" }).catch((e) => log(tag, "nav-err", String(e).slice(0, 80)));
  await page.waitForTimeout(6_000);
  await page.screenshot({ path: `${OUT}/41-${tag}.png` });
  report[tag] = await scanPage(tag);
}
fs.writeFileSync(`${OUT}/findings.json`, JSON.stringify(report, null, 2));
for (const [tag, rows] of Object.entries(report)) {
  console.log(`== ${tag}: ${rows.length} CJK nodes`);
  for (const r of rows.slice(0, 15)) console.log("  ", JSON.stringify(r.text), "| cls:", r.cls);
}
console.log("OUT:", OUT);
await browser.close();
