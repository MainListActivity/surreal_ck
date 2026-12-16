// VER/VO 只读+权限边界：owner/member 双上下文办公室页核验
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/ver-vo/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });

async function loginCtx(email, password) {
  const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("https://l.maplayer.top/auth/login", { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    let ok = false;
    for (const frame of page.frames()) {
      const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
      if ((await input.count()) > 0) {
        await input.fill(email);
        await frame.locator('input[type="password"]').first().fill(password);
        await frame.locator('button[type="submit"]').first().click();
        ok = true; break;
      }
    }
    if (ok) break;
    if (Date.now() > deadline) throw new Error("login timeout " + email);
    await page.waitForTimeout(700);
  }
  await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
  await page.waitForTimeout(4_000);
  return { ctx, page };
}

const owner = await loginCtx(process.env.OWNER_EMAIL, process.env.OWNER_PW);
const member = await loginCtx(process.env.MEMBER_EMAIL, process.env.MEMBER_PW);

for (const [label, sess] of [["owner", owner], ["member", member]]) {
  const page = sess.page;
  // member 需进 qa-d45-live2（默认落自己 workspace）——用切换或直达 URL
  await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(6_000);
  await page.screenshot({ path: `${OUT}/a0-${label}-home.png` });
  const officeNav = page.locator('nav button:has-text("办公室"), aside button:has-text("办公室"), a:has-text("办公室")').first();
  const navCount = await officeNav.count();
  log(label, "office-nav:", navCount > 0 ? "found" : "MISSING");
  if (navCount === 0) continue;
  await officeNav.click();
  await page.waitForTimeout(5_000);
  await page.screenshot({ path: `${OUT}/a1-${label}-office.png` });
  const text = await page.evaluate(() => document.body.innerText);
  const fatal = /加载失败|fatal|crash/i.test(text);
  log(label, "office-page:", fatal ? "FATAL-ERROR" : "loads-ok", "| len:", text.length);
  // 员工管理动作可见性对比（participant 不应有管理动作）
  const adminActions = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim()).filter(Boolean);
    return btns.filter((t) => /暂停|恢复|退休|创建员工|新建员工|pause|resume|retire/i.test(t));
  });
  const bodySlice = text.replace(/\s+/g, " ").slice(0, 220);
  log(label, "admin-actions-visible:", JSON.stringify(adminActions), "| body:", bodySlice);
  fs.writeFileSync(`${OUT}/${label}-office-text.txt`, text);
}
console.log("OUT:", OUT);
await browser.close();
