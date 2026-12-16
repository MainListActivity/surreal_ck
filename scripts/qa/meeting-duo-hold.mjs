#!/usr/bin/env node
// 生产双人合成会议持有器 v2：两个独立浏览器、两个合成身份。
// 主持人建私有大会 → 开录制+实时转写 → 邀请成员为发言人 → 成员凭编号加入；
// 主持人麦克风注入编号语音 WAV（每 10s 整句「现在是第N段语音测试」），供转写缺段检测。
// 按 dot 六条判据自动记录：重连时长、403 计数、房间 ID 不变、转写段、事件时间线、结束封存观测。
//
// 安全契约（血泪教训）：无论任何失败路径，只要房间已建，finally 中必须尽力结束会议——
// 孤儿房间会被发布闸看到并拦截真实发布。
//
// 用法：
//   QA_EMAIL=... QA_PASSWORD=... QA2_EMAIL=... QA2_PASSWORD=... QA_SLUG=qa-d45-live2 \
//   HOLD_MINUTES=40 node scripts/qa/meeting-duo-hold.mjs
// 凭证只从环境变量读取，绝不打印、不进日志、不进事件文件。

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const BASE_URL = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
const SLUG = process.env.QA_SLUG ?? "qa-d45-live2";
const HOLD_MINUTES = Number(process.env.HOLD_MINUTES ?? "40");
const SEATS = process.env.MEETING_SEATS ?? "2";
const NUMBERED_WAV = process.env.NUMBERED_WAV ?? "/home/ubuntu/qa-d45/duo/numbered2.wav";
const OUT_DIR = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/duo/run-${Date.now()}`;
const SKIP_MEMBER = process.env.SKIP_MEMBER === "1";

const SIDES = {
  host: { email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD },
  member: { email: process.env.QA2_EMAIL, password: process.env.QA2_PASSWORD },
};
if (!SIDES.host.email || !SIDES.host.password || (!SKIP_MEMBER && (!SIDES.member.email || !SIDES.member.password))) {
  console.error("缺 QA_EMAIL/QA_PASSWORD（与 QA2_*）环境变量");
  process.exit(2);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const eventFile = path.join(OUT_DIR, "events.jsonl");
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
const emit = (side, event, detail = "") => {
  const row = JSON.stringify({ t: new Date().toISOString(), ms: Date.now(), side, event, detail });
  fs.appendFileSync(eventFile, row + "\n");
  log(`${side} ${event}${detail ? ` ${detail}` : ""}`);
};

const TRUSTED_HOSTS = new Set(["l.maplayer.top", "o.maplayer.top", "www.maplayer.top", "auth.maplayer.top"]);
function assertTrusted(url) {
  const host = new URL(url).hostname;
  if (!TRUSTED_HOSTS.has(host)) throw new Error(`凭证填写目标不可信：${host}——停止`);
}

async function shot(page, side, tag) {
  await page.screenshot({ path: path.join(OUT_DIR, `${side}-${tag}.png`), fullPage: false }).catch(() => undefined);
}

async function login(page, { email, password }) {
  await page.goto(`${BASE_URL}/auth/login`, { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    for (const frame of page.frames()) {
      const emailInput = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
      if ((await emailInput.count()) > 0) {
        assertTrusted(page.url());
        assertTrusted(frame.url());
        await emailInput.fill(email);
        await frame.locator('input[type="password"]').first().fill(password);
        await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("Sign in"), button:has-text("继续")').first().click();
        return;
      }
    }
    if (Date.now() > deadline) throw new Error("登录表单 90s 未出现");
    await page.waitForTimeout(800);
  }
}

async function launchSide(side, extraArgs) {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      ...extraArgs,
    ],
  });
  const context = await browser.newContext({
    locale: "zh-CN",
    permissions: ["camera", "microphone"],
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 SckSynth/1-${side}`,
  });
  await context.addInitScript(() => { window.confirm = () => true; });
  const page = await context.newPage();
  page.on("pageerror", (error) => emit(side, "pageerror", String(error).slice(0, 160)));
  page.on("response", async (res) => {
    const url = res.url();
    if (res.status() === 403) emit(side, "http-403", url.slice(0, 140));
    else if (res.status() >= 400 && url.includes("/api/meeting/")) {
      let body = "";
      try { body = (await res.text()).slice(0, 160); } catch { /* 无体 */ }
      emit(side, `http-${res.status()}`, `${url.slice(0, 110)} ${body}`);
    }
    // 会议控制面 POST 全部记录状态与耗时的端点证据（录制/转写激活排查）。
    if (url.includes("/api/meeting/sfu/rooms/") && res.request().method() !== "GET") {
      emit(side, "api-write", `${res.request().method()} ${res.status()} ${url.split("/rooms/")[1]?.slice(0, 80) ?? ""}`);
    }
  });
  return { browser, page };
}

function createStatusTracker(side, page) {
  let state = "unknown";
  let disconnectedAt = 0;
  let stopped = false;
  const poll = async () => {
    while (!stopped) {
      try {
        const body = await page.locator("body").textContent().catch(() => "") ?? "";
        let next = state;
        if (/已连接 · 私有媒体/.test(body)) next = "connected";
        else if (/网络变化，正在自动重连|连接失败，重试中/.test(body)) next = "reconnecting";
        else if (/会议已结束、你已被移出/.test(body)) next = "terminated";
        if (next !== state) {
          const now = Date.now();
          if (state === "connected" && next === "reconnecting") {
            disconnectedAt = now;
            emit(side, "media-disconnect");
          } else if (state === "reconnecting" && next === "connected") {
            emit(side, "media-reconnected", `after=${((now - disconnectedAt) / 1000).toFixed(1)}s`);
          } else {
            emit(side, `state-${next}`, `from=${state}`);
          }
          state = next;
        }
      } catch { /* 页面切换中 */ }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  };
  return { stop: () => { stopped = true; }, start: () => void poll(), state: () => state };
}

async function enterMeetingPage(page, side) {
  await page.goto(`${BASE_URL}/w/${encodeURIComponent(SLUG)}/meeting`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5_000);
  const entry = page.locator('button:has-text("创建或加入私有大会")').first();
  const deadline = Date.now() + 45_000;
  for (;;) {
    if ((await entry.count()) > 0) break;
    if (Date.now() > deadline) {
      await shot(page, side, "entry-missing");
      const body = (await page.locator("body").textContent() ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
      throw new Error(`${side} 私有大会入口 45s 未出现：${body}`);
    }
    await page.waitForTimeout(1_000);
  }
  await entry.dispatchEvent("click");
  await page.waitForTimeout(3_000);
}

async function waitConnected(page, side, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const body = await page.locator("body").textContent() ?? "";
    if (/已连接 · 私有媒体/.test(body) || (await page.locator("video, audio").count()) > 0) return;
    if (/会议已结束、你已被移出/.test(body)) throw new Error(`${side} 入会被拒/终态`);
    if (Date.now() > deadline) {
      await shot(page, side, "join-timeout");
      throw new Error(`${side} ${timeoutMs / 1000}s 内未入会`);
    }
    await page.waitForTimeout(1_000);
  }
}

async function clickIfVisible(page, texts, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  const selector = texts.map((t) => `button:has-text("${t}")`).join(", ");
  for (;;) {
    const button = page.locator(selector).first();
    if ((await button.count()) > 0) {
      await button.dispatchEvent("click");
      return true;
    }
    if (Date.now() > deadline) return false;
    await page.waitForTimeout(500);
  }
}

async function tryEndMeeting(hostPage, roomId, note) {
  // 尽力结束会议：按钮在就点；任何异常只记录不抛出——清理不能遮掉主错误。
  try {
    const endButton = hostPage.locator('button:has-text("结束大会"), button:has-text("结束会议")').first();
    if ((await endButton.count()) > 0) {
      emit("host", `end-clicked-${note}`);
      await endButton.dispatchEvent("click");
      await hostPage.waitForTimeout(3_000);
      emit("host", "ended", `room=${roomId} via=${note}`);
      return true;
    }
    emit("host", "end-button-missing", note);
  } catch (error) {
    emit("host", "end-attempt-failed", String(error).slice(0, 120));
  }
  return false;
}

async function main() {
  const startedAt = Date.now();
  let roomId = "";
  let stopping = false;
  let ended = false;
  process.on("SIGTERM", () => { stopping = true; });
  process.on("SIGINT", () => { stopping = true; });

  const host = await launchSide("host", [`--use-file-for-fake-audio-capture=${NUMBERED_WAV}`]);
  const member = SKIP_MEMBER ? { browser: null, page: null } : await launchSide("member", []);
  const hostTracker = createStatusTracker("host", host.page);
  const memberTracker = SKIP_MEMBER
    ? { stop: () => undefined, start: () => undefined, state: () => "skip" }
    : createStatusTracker("member", member.page);

  try {
    log("两端登录中");
    if (SKIP_MEMBER) {
      await login(host.page, SIDES.host);
      await host.page.waitForURL((url) => url.hostname === new URL(BASE_URL).hostname, { timeout: 60_000 });
    } else {
      await Promise.all([login(host.page, SIDES.host), login(member.page, SIDES.member)]);
      await Promise.all([
        host.page.waitForURL((url) => url.hostname === new URL(BASE_URL).hostname, { timeout: 60_000 }),
        member.page.waitForURL((url) => url.hostname === new URL(BASE_URL).hostname, { timeout: 60_000 }),
      ]);
    }
    await host.page.waitForTimeout(4_000);
    emit("harness", "logged-in");

    // —— 主持人建会 ——
    host.page.on("response", async (res) => {
      try {
        if (res.url().endsWith("/api/meeting/sfu/rooms") && res.request().method() === "POST") {
          roomId = JSON.parse(await res.text()).id ?? roomId;
          emit("host", "room-created", `room=${roomId}`);
        }
      } catch { /* 非创建响应 */ }
    });
    await enterMeetingPage(host.page, "host");
    const seatsInput = host.page.locator('input[type="number"]').first();
    if ((await seatsInput.count()) === 0) throw new Error("未找到会议人数输入——私有会议入口未就绪");
    await seatsInput.fill(SEATS);
    await host.page.locator('button:has-text("创建私有大会")').first().dispatchEvent("click");
    emit("host", "create-submitted");
    await waitConnected(host.page, "host");
    hostTracker.start();
    emit("host", "joined", `room=${roomId || "unknown"}`);
    await shot(host.page, "host", "joined");
    if (await clickIfVisible(host.page, ["开启麦克风"], 5_000)) emit("host", "mic-enabled");
    else emit("host", "mic-button-missing");

    // —— 开录制 + 转写：busy 期按钮 disabled 吞点击，未激活须重试 ——
    for (let attempt = 1; attempt <= 3; attempt++) {
      const startButton = host.page.locator('button:has-text("开始录制")').first();
      if ((await host.page.locator('button:has-text("停止录制")').count()) > 0) break;
      if ((await startButton.count()) === 0) { if (attempt === 3) emit("host", "recording-button-missing"); await host.page.waitForTimeout(2_000); continue; }
      // 等按钮脱离 disabled（busy 期点击无效）
      for (let w = 0; w < 15; w++) {
        if (await startButton.isEnabled().catch(() => false)) break;
        await host.page.waitForTimeout(1_000);
      }
      await startButton.dispatchEvent("click");
      emit("host", "recording-clicked", `attempt=${attempt}`);
      const deadline = Date.now() + 20_000;
      let on = false;
      while (Date.now() < deadline) {
        if ((await host.page.locator('button:has-text("停止录制")').count()) > 0) { on = true; break; }
        await host.page.waitForTimeout(1_000);
      }
      if (on) { emit("host", "recording-started"); break; }
      const alert = (await host.page.locator('p[role="alert"]').first().textContent().catch(() => "") ?? "").trim().slice(0, 120);
      emit("host", "recording-not-active", `attempt=${attempt} ${alert}`);
    }
    if (await clickIfVisible(host.page, ["开启实时转写"])) {
      let on = false;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if ((await host.page.locator('button:has-text("停止实时转写")').count()) > 0) { on = true; break; }
        await host.page.waitForTimeout(1_000);
      }
      emit("host", on ? "transcription-started" : "transcription-not-active");
    } else emit("host", "transcription-button-missing");

    if (!SKIP_MEMBER) {
      // —— 邀请成员为发言人：API 直发（UI select 依赖 contacts 异步加载不稳定；
      //     同步抓 select 诊断快照供 UI 层问题归档）——
      try {
        const optionsDump = await host.page.locator("select").first().evaluate((el) => el instanceof HTMLSelectElement ? [...el.options].map((o) => o.label).join("|") : "not-select").catch(() => "no-select");
        emit("host", "invite-select-options", optionsDump.slice(0, 140));
      } catch { emit("host", "invite-select-options", "dump-failed"); }
      try {
        const memberSelect = host.page.locator("select").first();
        const label = process.env.QA2_EMAIL ?? "";
        await memberSelect.selectOption({ label }, { timeout: 12_000 });
        await host.page.locator("select").nth(1).selectOption({ label: "发言" });
        await host.page.locator('button:has-text("添加邀请")').first().dispatchEvent("click");
        emit("host", "member-invited", `label=${label.replace(/@.*/, "@***")}`);
        await host.page.waitForTimeout(1_500);
      } catch (error) {
        await shot(host.page, "host", "invite-failed");
        emit("host", "member-invite-failed", String(error).split("\n")[0].slice(0, 120));
      }

      // —— 成员凭编号加入（后于录制开始，走录制知情确认路径）——
      await enterMeetingPage(member.page, "member");
      const idInput = member.page.locator('input[autocomplete="off"]').first();
      if ((await idInput.count()) === 0) throw new Error("成员侧未找到大会编号输入");
      await idInput.fill(roomId);
      await member.page.locator('button:has-text("加入大会")').first().dispatchEvent("click");
      emit("member", "join-submitted", `room=${roomId}`);
      // 录制知情确认是 checkbox（RecordingDisclosure），不是按钮。
      try {
        const consentBox = member.page.locator('input[type="checkbox"]').first();
        if ((await consentBox.count()) > 0) {
          await consentBox.dispatchEvent("click");
          emit("member", "recording-consent-checked");
        } else {
          // 兜底：点文字标签
          await member.page.locator('text=我已知情并确认进入录制会议').first().dispatchEvent("click").catch(() => undefined);
        }
      } catch { /* 无确认门 */ }
      await waitConnected(member.page, "member");
      memberTracker.start();
      emit("member", "joined");
      await shot(member.page, "member", "joined");
      if (await clickIfVisible(member.page, ["开启麦克风"], 5_000)) emit("member", "mic-enabled");
    }

    // —— 持有循环 ——
    emit("harness", "holding", `room=${roomId}`);
    const holdUntil = startedAt + HOLD_MINUTES * 60_000;
    for (;;) {
      await host.page.waitForTimeout(15_000);
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      log(`DUO-HOLD alive t=+${elapsed}s room=${roomId || "unknown"} host=${hostTracker.state()} member=${memberTracker.state()}`);
      const terminated = hostTracker.state() === "terminated" || (!SKIP_MEMBER && memberTracker.state() === "terminated");
      if (terminated && !stopping) {
        emit("harness", "unexpected-termination");
        process.exitCode = 1;
        break;
      }
      if (stopping || Date.now() >= holdUntil) break;
    }

    // —— 抓取转写段（缺段检测输入）——
    try {
      const segments = await host.page.locator(".transcript ol li").evaluateAll((nodes) =>
        nodes.map((li) => ({
          speaker: li.querySelector(".meta strong")?.textContent ?? "",
          time: li.querySelector("time")?.getAttribute("datetime") ?? "",
          text: li.querySelector("p")?.textContent ?? "",
        })));
      fs.writeFileSync(path.join(OUT_DIR, "transcript.json"), JSON.stringify(segments, null, 2));
      emit("host", "transcript-scraped", `segments=${segments.length}`);
    } catch (error) {
      emit("host", "transcript-scrape-failed", String(error).slice(0, 120));
    }

    // —— 结束会议 ——
    ended = await tryEndMeeting(host.page, roomId, "normal");
    if (!SKIP_MEMBER) {
      await member.page.waitForTimeout(5_000);
      const memberBody = await member.page.locator("body").textContent().catch(() => "") ?? "";
      emit("member", "post-end-state", /会议已结束、你已被移出/.test(memberBody) ? "terminated-shown" : "no-terminal-copy");
      await shot(member.page, "member", "final");
    }
    await shot(host.page, "host", "final");
    emit("harness", "done", `outdir=${OUT_DIR}`);
  } catch (error) {
    emit("harness", "fatal", String(error).split("\n")[0].slice(0, 200));
    process.exitCode = process.exitCode || 2;
    // 血泪教训：任何失败路径都必须尽力结束会议——孤儿房间会被发布闸看到并拦真实发布。
    if (roomId && !ended) {
      emit("harness", "cleanup-end-attempt", `room=${roomId}`);
      ended = await tryEndMeeting(host.page, roomId, "cleanup");
    }
    throw error;
  } finally {
    hostTracker.stop();
    memberTracker.stop();
    await host.browser.close().catch(() => undefined);
    await member.browser?.close().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(`${new Date().toISOString()} DUO-HOLD fatal: ${String(error).split("\n")[0].slice(0, 240)}`);
  process.exit(2);
});
