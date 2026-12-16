#!/usr/bin/env node
// 生产合成会议持有器：登录 QA 账号 → 建私有会议 → 以真实浏览器媒体入会并保持，
// 供发布闸（有人开会拦发布）与跨发布重连验收使用。
//
// 用法：
//   QA_EMAIL=... QA_PASSWORD=... QA_SLUG=qa-d45-live2 HOLD_MINUTES=45 \
//   node scripts/qa/meeting-gate-hold.mjs
//
// 行为契约：
// - 入会后每 30s 打一行 `GATE-HOLD alive t=+Ns room=<id>`——部署前据此确认房间活着。
// - 会议意外断开（非主动结束）立即非零退出，不静默。
// - 到时或 SIGTERM 主动结束会议（点「结束会议」），房间关闭后退出 0。
// - 凭证只从环境变量读取，绝不打印、不打进日志。

import { chromium } from "playwright";

const BASE_URL = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
const EMAIL = process.env.QA_EMAIL;
const PASSWORD = process.env.QA_PASSWORD;
const SLUG = process.env.QA_SLUG ?? "qa-d45-live2";
const HOLD_MINUTES = Number(process.env.HOLD_MINUTES ?? "45");
const SEATS = process.env.MEETING_SEATS ?? "2";

if (!EMAIL || !PASSWORD) {
  console.error("缺 QA_EMAIL/QA_PASSWORD 环境变量");
  process.exit(2);
}

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
const TRUSTED_HOSTS = new Set(["l.maplayer.top", "o.maplayer.top", "www.maplayer.top", "auth.maplayer.top"]);

function assertTrusted(url) {
  const host = new URL(url).hostname;
  if (!TRUSTED_HOSTS.has(host)) throw new Error(`凭证填写目标不可信：${host}——停止`);
}

async function login(page) {
  await page.goto(`${BASE_URL}/auth/login`, { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    for (const frame of page.frames()) {
      const email = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
      if ((await email.count()) > 0) {
        assertTrusted(page.url());
        assertTrusted(frame.url());
        await email.fill(EMAIL);
        const password = frame.locator('input[type="password"]').first();
        await password.fill(PASSWORD);
        await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("Sign in"), button:has-text("继续")').first().click();
        return;
      }
    }
    if (Date.now() > deadline) throw new Error("登录表单 90s 未出现");
    await page.waitForTimeout(800);
  }
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });
  let ended = false;
  let roomId = "";
  const startedAt = Date.now();
  try {
    const context = await browser.newContext({
      locale: "zh-CN",
      permissions: ["camera", "microphone"],
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 SckSynth/1",
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => log(`pageerror: ${String(error).slice(0, 160)}`));
    page.on("response", async (res) => {
      try {
        if (res.url().endsWith("/api/meeting/sfu/rooms") && res.request().method() === "POST") {
          roomId = JSON.parse(await res.text()).id ?? roomId;
        }
      } catch { /* 非创建响应 */ }
    });

    log("登录中");
    await login(page);
    // 登录后跳回应用——等应用壳出现再直进会议页。
    await page.waitForURL((url) => url.hostname === new URL(BASE_URL).hostname, { timeout: 60_000 });
    await page.waitForTimeout(4_000);

    log(`进入会议页 /w/${SLUG}/meeting`);
    await page.goto(`${BASE_URL}/w/${encodeURIComponent(SLUG)}/meeting`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4_000);

    // 进私有大会视图（SFU 房间——团队会议默认 mesh 不经 LiveKit，不计入闸）。
    await page.locator('button:has-text("创建或加入私有大会")').first().dispatchEvent("click");
    await page.waitForTimeout(3_000);

    // 建私有会议：人数表单 + 创建按钮（PrivateMeeting.svelte 的 create 表单）。
    const seatsInput = page.locator('input[type="number"]').first();
    if ((await seatsInput.count()) === 0) throw new Error("未找到会议人数输入——私有会议入口未就绪（套餐/容量？）");
    await seatsInput.fill(SEATS);
    await page.locator('button:has-text("创建私有大会"), button:has-text("Create private meeting")').first().dispatchEvent("click");
    log("已提交创建，等待入会");

    // 入会完成的判据：连接状态文案或媒体元素出现。
    const deadline = Date.now() + 60_000;
    for (;;) {
      const body = await page.locator("body").textContent() ?? "";
      if (/已连接|connected/i.test(body) || (await page.locator("video, audio").count()) > 0) break;
      if (/结束|已满|失败|denied|forbidden/i.test(body) && !/结束会议/.test(body)) throw new Error(`入会失败迹象：${body.trim().slice(0, 120)}`);
      if (Date.now() > deadline) throw new Error("60s 内未入会");
      await page.waitForTimeout(1_000);
    }
    log(`GATE-HOLD alive t=+0s room=${roomId || "unknown"}`);

    // 持有循环：SIGTERM/超时主动结束；掉线立即非零退出。
    const holdUntil = startedAt + HOLD_MINUTES * 60_000;
    let stopping = false;
    process.on("SIGTERM", () => { stopping = true; });
    process.on("SIGINT", () => { stopping = true; });
    for (;;) {
      await page.waitForTimeout(30_000);
      const body = await page.locator("body").textContent().catch(() => "") ?? "";
      const alive = /已连接|connected|重连中|reconnecting/i.test(body);
      if (!alive && !stopping) {
        log(`GATE-HOLD dropped t=+${Math.floor((Date.now() - startedAt) / 1000)}s——会议意外断开`);
        process.exitCode = 1;
        return;
      }
      log(`GATE-HOLD alive t=+${Math.floor((Date.now() - startedAt) / 1000)}s room=${roomId || "unknown"}`);
      if (stopping || Date.now() >= holdUntil) break;
    }

    // 主动结束会议——闸验证完后发布须能继续，不留房。
    const endButton = page.locator('button:has-text("结束大会"), button:has-text("结束会议"), button:has-text("End meeting")').first();
    if ((await endButton.count()) > 0) {
      await endButton.dispatchEvent("click");
      await page.waitForTimeout(2_000);
      // 结束确认（若有确认钮）。
      const confirm = page.locator('button:has-text("确认"), button:has-text("确定"), button:has-text("Confirm")').first();
      if ((await confirm.count()) > 0) await confirm.dispatchEvent("click").catch(() => undefined);
      ended = true;
      log("GATE-HOLD done reason=ended-by-holder");
    } else {
      log("GATE-HOLD done reason=timeout-no-end-button（房间将依空无参与者超时自然回收）");
    }
  } finally {
    await browser.close().catch(() => undefined);
    if (!ended && process.exitCode !== 1) log("浏览器已关闭");
  }
}

main().catch((error) => {
  console.error(`${new Date().toISOString()} GATE-HOLD fatal: ${String(error).slice(0, 240)}`);
  process.exit(2);
});
