// #804 生产实证：点击「开启实时转写」后提示出现时延测量。
// 测四点：点击→「转写正在启动」提示可见、按钮翻转「停止实时转写」、提示撤下（provider 就绪）、指示出现。
// 单人会议即可——提示状态机不依赖成员。结束会议兜底。
import { chromium } from "playwright";
import fs from "node:fs";

const BASE_URL = "https://l.maplayer.top";
const SLUG = process.env.QA_SLUG ?? "qa-d45-live2";
const OUT_DIR = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/probe-804-${Date.now()}`;
const email = process.env.QA_EMAIL;
const password = process.env.QA_PASSWORD;
if (!email || !password) { console.error("缺 QA 凭证"); process.exit(2); }
fs.mkdirSync(OUT_DIR, { recursive: true });
const rows = [];
const emit = (event, detail = "") => {
  const row = { t: new Date().toISOString(), ms: Date.now(), event, detail };
  rows.push(row);
  console.log(`${row.t} ${event} ${detail}`);
};

const TRUSTED = new Set(["l.maplayer.top", "o.maplayer.top", "www.maplayer.top", "auth.maplayer.top"]);
async function main() {
  const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
  const context = await browser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"] });
  await context.addInitScript(() => { window.confirm = () => true; });
  const page = await context.newPage();
  let roomId = "";
  page.on("response", async (res) => {
    try {
      if (res.url().endsWith("/api/meeting/sfu/rooms") && res.request().method() === "POST") {
        roomId = JSON.parse(await res.text()).id ?? roomId;
        emit("room-created", roomId);
      }
    } catch { /* 忽略 */ }
  });
  let ended = false;
  try {
    await page.goto(`${BASE_URL}/auth/login`, { waitUntil: "domcontentloaded" });
    const deadline = Date.now() + 90_000;
    for (;;) {
      let filled = false;
      for (const frame of page.frames()) {
        const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
        if ((await input.count()) > 0) {
          if (!TRUSTED.has(new URL(page.url()).hostname) || !TRUSTED.has(new URL(frame.url()).hostname)) throw new Error("凭证目标不可信");
          await input.fill(email);
          await frame.locator('input[type="password"]').first().fill(password);
          await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("Sign in"), button:has-text("继续")').first().click();
          filled = true;
          break;
        }
      }
      if (filled) break;
      if (Date.now() > deadline) throw new Error("登录表单超时");
      await page.waitForTimeout(800);
    }
    await page.waitForURL((url) => url.hostname === "l.maplayer.top", { timeout: 60_000 });
    await page.waitForTimeout(3_000);
    emit("logged-in");

    await page.goto(`${BASE_URL}/w/${encodeURIComponent(SLUG)}/meeting`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5_000);
    await page.locator('button:has-text("创建或加入私有大会")').first().dispatchEvent("click");
    await page.waitForTimeout(3_000);
    await page.locator('input[type="number"]').first().fill("2");
    await page.locator('button:has-text("创建私有大会")').first().dispatchEvent("click");
    emit("create-submitted");
    const connectDeadline = Date.now() + 60_000;
    for (;;) {
      const body = await page.locator("body").textContent() ?? "";
      if (/已连接 · 私有媒体/.test(body)) break;
      if (Date.now() > connectDeadline) throw new Error("入会超时");
      await page.waitForTimeout(800);
    }
    emit("joined");
    const mic = page.locator('button:has-text("开启麦克风")').first();
    if ((await mic.count()) > 0) { await mic.dispatchEvent("click"); emit("mic-enabled"); }
    await page.waitForTimeout(2_000);

    // —— 核心测量 ——
    const startButton = page.locator('button:has-text("开启实时转写")').first();
    if ((await startButton.count()) === 0) throw new Error("开启实时转写按钮不在");
    const clickAt = Date.now();
    await startButton.dispatchEvent("click");
    emit("transcription-clicked");
    let hintAt = 0, flipAt = 0, hintGoneAt = 0, indicatorAt = 0, busyAt = 0;
    const measureDeadline = Date.now() + 60_000;
    while (Date.now() < measureDeadline) {
      const body = await page.locator("body").textContent().catch(() => "") ?? "";
      const now = Date.now();
      if (!hintAt && /转写正在启动/.test(body)) { hintAt = now; emit("hint-visible", `+${now - clickAt}ms`); }
      if (!busyAt && /启动中|开启中/.test(body)) { busyAt = now; emit("busy-visible", `+${now - clickAt}ms`); }
      if (!flipAt && (await page.locator('button:has-text("停止实时转写")').count()) > 0) { flipAt = now; emit("button-flipped", `+${now - clickAt}ms`); }
      if (hintAt && !hintGoneAt && !/转写正在启动/.test(body)) { hintGoneAt = now; emit("hint-cleared", `+${now - clickAt}ms 提示持续=${now - hintAt}ms`); }
      if (!indicatorAt && /AI 实时转写中/.test(body)) { indicatorAt = now; emit("indicator-visible", `+${now - clickAt}ms`); }
      if (hintAt && flipAt && hintGoneAt) break;
      await page.waitForTimeout(150);
    }
    await page.screenshot({ path: `${OUT_DIR}/after-transcription.png` });
    emit("summary", `hint=+${hintAt ? hintAt - clickAt : "N/A"}ms flip=+${flipAt ? flipAt - clickAt : "N/A"}ms cleared=+${hintGoneAt ? hintGoneAt - clickAt : "N/A"}ms indicator=+${indicatorAt ? indicatorAt - clickAt : "N/A"}ms`);

    // —— 断线复显补证（老板要求）：转写激活后断网 6 秒，提示应复现；恢复后应撤下 ——
    await page.waitForTimeout(3_000);
    const offAt = Date.now();
    await context.setOffline(true);
    emit("offline-injected");
    let reappearAt = 0;
    const offDeadline = Date.now() + 7_000;
    while (Date.now() < offDeadline) {
      const body = await page.locator("body").textContent().catch(() => "") ?? "";
      if (!reappearAt && /转写正在启动/.test(body)) { reappearAt = Date.now(); emit("hint-reappeared-offline", `+${reappearAt - offAt}ms`); }
      await page.waitForTimeout(300);
    }
    await page.screenshot({ path: `${OUT_DIR}/offline-hint.png` });
    await context.setOffline(false);
    emit("online-restored");
    let clearedAgainAt = 0;
    const onDeadline = Date.now() + 30_000;
    while (Date.now() < onDeadline) {
      const body = await page.locator("body").textContent().catch(() => "") ?? "";
      if (!clearedAgainAt && reappearAt && !/转写正在启动/.test(body) && /AI 实时转写中/.test(body)) { clearedAgainAt = Date.now(); emit("hint-cleared-after-reconnect", `+${clearedAgainAt - offAt}ms`); break; }
      if (!reappearAt) break;
      await page.waitForTimeout(500);
    }
    emit("offline-recheck", { reappeared: !!reappearAt, clearedAgain: !!clearedAgainAt });
    await page.screenshot({ path: `${OUT_DIR}/after-reconnect.png` });
    // 说一段话验证转写产出
    await page.waitForTimeout(15_000);
    const body = await page.locator("body").textContent() ?? "";
    emit("transcript-presence", /实时转写|转写中/.test(body) ? "transcribing-alive" : "unknown");
  } finally {
    try {
      const endButton = page.locator('button:has-text("结束大会"), button:has-text("结束会议")').first();
      if ((await endButton.count()) > 0) {
        await endButton.dispatchEvent("click");
        await page.waitForTimeout(3_000);
        ended = true;
        emit("ended", `room=${roomId}`);
      }
    } catch (error) { emit("end-failed", String(error).slice(0, 100)); }
    fs.writeFileSync(`${OUT_DIR}/probe.json`, JSON.stringify(rows, null, 2));
    await browser.close();
  }
  if (!ended) { console.error("WARN 会议未能干净结束"); process.exit(3); }
}
main().catch((error) => { console.error(error); process.exit(1); });
