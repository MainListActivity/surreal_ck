// 通用 QA 浏览器驱动：登录并保持 page 暴露给后续步骤（命令化）
import { chromium } from "playwright";
import fs from "node:fs";

const SLUG = process.env.QA_SLUG || "qa-d45-live2";
export async function login() {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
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
  return { browser, page };
}
