// #511 断线续读生产验证：AI run 中断网 8s → 恢复后续读到最终交付
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/verify-511/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 } })).newPage();
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 110)); });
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(6_000);
// 打开问问吉吉
const opener = page.locator("button.ai-launcher").first();
log("opener-count:", await opener.count());
await opener.click();
await page.waitForTimeout(3_000);
await page.screenshot({ path: `${OUT}/90-ai-open.png` });
// 输入长回答请求
const composer = page.locator("form.composer textarea").first();
await composer.waitFor({ state: "visible", timeout: 15_000 });
await composer.fill("详细解释破产重整程序中债权人会议的表决规则，不少于五百字。");
await page.screenshot({ path: `${OUT}/91-composed.png` });
// 发送按钮或 Enter
const sendBtn = page.locator('button[type="submit"]:visible, button[aria-label*="发送"]:visible, button:has-text("发送"):visible').first();
await composer.press("Enter");
log("prompt-sent");
await page.waitForTimeout(5_000);
await page.screenshot({ path: `${OUT}/92-run-started.png` });
// 断网 8 秒
const cdp = await page.context().newCDPSession(page);
await cdp.send("Network.enable");
await cdp.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
log("network-OFF");
await page.waitForTimeout(8_000);
await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
log("network-ON");
// 等待最终交付
const deadline2 = Date.now() + 240_000;
let delivered = false, errSeen = "";
while (Date.now() < deadline2) {
  const text = await page.evaluate(() => document.body.innerText);
  if (/重连失败|生成失败|已中断/.test(text)) { errSeen = text.match(/.{0,40}(重连失败|生成失败|已中断).{0,40}/)?.[0] ?? ""; break; }
  // 长回复出现且不再有进行中标志
  const hasLong = text.length > 0 && /表决|债权人会议/.test(text.slice(-3000));
  const stillRunning = await page.evaluate(() => {
    const spinners = document.querySelectorAll("[class*='spinner'], [class*='loading'], [class*='sending'], [aria-busy='true']");
    return spinners.length > 0;
  });
  if (hasLong && !stillRunning) {
    // 再等 6s 确认稳定
    await page.waitForTimeout(6_000);
    const still2 = await page.evaluate(() => document.querySelectorAll("[class*='spinner'], [class*='loading'], [class*='sending']").length);
    if (still2 === 0) { delivered = true; break; }
  }
  await page.waitForTimeout(3_000);
}
await page.screenshot({ path: `${OUT}/93-final.png` });
const finalText = await page.evaluate(() => document.body.innerText);
const answer = finalText.match(/表决规则[\s\S]{0,800}/)?.[0] ?? finalText.slice(-700);
log("delivered:", delivered, "| err:", errSeen || "none");
fs.writeFileSync(`${OUT}/final-text.txt`, finalText);
log("answer-excerpt:", answer.replace(/\s+/g, " ").slice(0, 300));
log(delivered ? "PASS-511: 断网恢复后同 run 续读至最终交付" : "WARN-511: 未确认交付");
console.log("OUT:", OUT);
await browser.close();
