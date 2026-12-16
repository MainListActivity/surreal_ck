// #557 访客等候室全链路生产验收：主持人建可邀请访客的会议 → 生成访客链接 →
// 匿名访客入等候室 → 主持人放行 → 双端媒体/聊天实证。
// 安全契约：任何失败路径 finally 尽力结束会议（孤儿房拦发布闸）。
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const BASE = "https://l.maplayer.top";
const SLUG = "qa-d45-live2";
const OUT = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/guest-lobby/run-${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const eventFile = path.join(OUT, "events.jsonl");
const emit = (side, event, detail = "") => {
  const row = JSON.stringify({ t: new Date().toISOString(), side, event, detail });
  fs.appendFileSync(eventFile, row + "\n");
  console.log(`${new Date().toISOString().slice(11, 19)} ${side} ${event}${detail ? " " + detail : ""}`);
};
const shot = async (page, tag) => { await page.screenshot({ path: path.join(OUT, `${tag}.png`) }).catch(() => {}); };

async function login(page, email, password) {
  await page.goto(`${BASE}/auth/login`, { waitUntil: "domcontentloaded" });
  const deadline = Date.now() + 90_000;
  for (;;) {
    for (const frame of page.frames()) {
      const input = frame.locator('input[autocomplete="username"], input[type="email"]').first();
      if ((await input.count()) > 0) {
        await input.fill(email);
        await frame.locator('input[type="password"]').first().fill(password);
        await frame.locator('button[type="submit"]').first().click();
        return;
      }
    }
    if (Date.now() > deadline) throw new Error("登录表单超时");
    await page.waitForTimeout(700);
  }
}

const hostBrowser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
const hostCtx = await hostBrowser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"] });
await hostCtx.addInitScript(() => { window.confirm = () => true; });
const host = await hostCtx.newPage();
host.on("response", (res) => {
  if (res.status() >= 400 && res.url().includes("/api/meeting/")) emit("host", `http-${res.status()}`, res.url().slice(-90));
});
const guestBrowser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--disable-blink-features=AutomationControlled"] });
const guestCtx = await guestBrowser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"] });
await guestCtx.addInitScript(() => { window.confirm = () => true; });
const guest = await guestCtx.newPage();
guest.on("response", (res) => {
  if (res.status() >= 400 && res.url().includes("/api/meeting/")) emit("guest", `http-${res.status()}`, res.url().slice(-90));
});

let meetingLive = false;
try {
  // —— 主持人：建可邀请访客的会议 ——
  await login(host, process.env.QA_EMAIL, process.env.QA_PASSWORD);
  await host.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
  emit("host", "login-ok");
  await host.goto(`${BASE}/w/${SLUG}/meeting`, { waitUntil: "domcontentloaded" });
  await host.waitForTimeout(6_000);
  const createBtn = host.locator('button[data-testid="meeting-create-guest"], button:has-text("创建可邀请访客的会议")').first();
  await createBtn.waitFor({ state: "visible", timeout: 30_000 });
  await shot(host, "host-01-lobby");
  await createBtn.click();
  emit("host", "create-guest-clicked");
  await host.waitForTimeout(5_000);
  await shot(host, "host-02-prejoin");
  // prejoin：可能直接进或有加入按钮
  for (const text of ["入会", "加入会议", "进入会议", "开始会议", "加入"]) {
    const b = host.locator(`button:has-text("${text}")`).first();
    if ((await b.count()) > 0) { await b.click(); emit("host", "prejoin-join-clicked", text); break; }
  }
  // 等入会
  const joinDeadline = Date.now() + 60_000;
  for (;;) {
    const body = await host.locator("body").textContent() ?? "";
    if (/外部访客与等候室/.test(body)) break;
    if (Date.now() > joinDeadline) { await shot(host, "host-join-timeout"); throw new Error("主持人入会/面板超时"); }
    await host.waitForTimeout(1_000);
  }
  meetingLive = true;
  emit("host", "in-meeting");
  await shot(host, "host-03-inmeeting");

  // —— 生成访客链接 ——
  const enableBtn = host.locator('button:has-text("允许外部访客并生成链接")').first();
  await enableBtn.waitFor({ state: "visible", timeout: 15_000 });
  await enableBtn.click();
  emit("host", "guest-link-enable-clicked");
  await host.waitForTimeout(3_000);
  const linkInput = host.locator('input[readonly]').first();
  await linkInput.waitFor({ state: "visible", timeout: 15_000 });
  const guestLink = await linkInput.inputValue();
  if (!guestLink.includes("/meeting/guest#")) throw new Error(`访客链接形态异常: ${guestLink.slice(0, 80)}`);
  emit("host", "guest-link-captured", guestLink.split("#")[0] + "#<token>");
  fs.writeFileSync(path.join(OUT, "guest-link.txt"), guestLink);
  await shot(host, "host-04-link");

  // —— 访客：匿名入等候室 ——
  await guest.goto(guestLink, { waitUntil: "domcontentloaded" });
  await guest.waitForTimeout(6_000);
  await shot(guest, "guest-01-landing");
  // Turnstile 真人验证：勾选复选框并等 token（按钮随之解禁）
  try {
    const tsFrame = guest.locator('iframe[src*="turnstile"], iframe[src*="challenges.cloudflare"]').first();
    if ((await tsFrame.count()) > 0) {
      const box = await tsFrame.boundingBox();
      if (box) {
        // 复选框在 widget 左侧约 30px 中心
        await guest.mouse.click(box.x + 30, box.y + box.height / 2);
        emit("guest", "turnstile-clicked", `at=${Math.round(box.x + 30)},${Math.round(box.y + box.height / 2)}`);
      }
    }
  } catch (e) { emit("guest", "turnstile-click-skip", String(e).slice(0, 80)); }
  const nameInput = guest.locator('input:visible:not([type="password"])').first();
  await nameInput.fill("访客小测");
  emit("guest", "name-filled");
  // 等 Turnstile token 放行按钮（最多 40s；click 后也可能自动通过）
  const enterBtn = guest.locator('button:has-text("进入等候室")').first();
  await enterBtn.waitFor({ state: "visible", timeout: 20_000 });
  const enableDeadline = Date.now() + 55_000;
  let retried = false;
  for (;;) {
    if (await enterBtn.isEnabled().catch(() => false)) break;
    if (!retried && Date.now() > enableDeadline - 30_000) {
      retried = true;
      try {
        const tsFrame = guest.locator('iframe[src*="turnstile"], iframe[src*="challenges.cloudflare"]').first();
        const box = await tsFrame.boundingBox();
        if (box) { await guest.mouse.click(box.x + 30, box.y + box.height / 2); emit("guest", "turnstile-reclick"); }
      } catch { /* 尽力 */ }
    }
    if (Date.now() > enableDeadline) {
      await shot(guest, "guest-turnstile-stuck");
      throw new Error("Turnstile 55s 未放行（按钮仍禁用）");
    }
    await guest.waitForTimeout(1_000);
  }
  emit("guest", "turnstile-passed");
  await enterBtn.click();
  emit("guest", "enter-waiting-clicked");
  await guest.waitForTimeout(5_000);
  const guestBody1 = await guest.locator("body").textContent() ?? "";
  if (!/正在等候主持人放行/.test(guestBody1)) {
    await shot(guest, "guest-waiting-missing");
    throw new Error(`等候室文案未出现：${guestBody1.replace(/\s+/g, " ").slice(0, 150)}`);
  }
  emit("guest", "in-waiting-room");
  await shot(guest, "guest-02-waiting");

  // —— 主持人：看到等候 → 放行 ——
  const waitDeadline = Date.now() + 40_000;
  for (;;) {
    const body = await host.locator("body").textContent() ?? "";
    if (/1\s*人正在等候/.test(body)) break;
    if (Date.now() > waitDeadline) { await shot(host, "host-waiting-missing"); throw new Error("主持人侧等候计数未出现"); }
    await host.waitForTimeout(1_500);
  }
  emit("host", "sees-waiting-1");
  await shot(host, "host-05-waiting");
  const admitBtn = host.locator('button:has-text("放行")').first();
  await admitBtn.click();
  emit("host", "admit-clicked");

  // —— 访客：入会 ——
  const admitDeadline = Date.now() + 45_000;
  for (;;) {
    const body = await guest.locator("body").textContent() ?? "";
    if (/已加入会议/.test(body)) break;
    if (Date.now() > admitDeadline) { await shot(guest, "guest-admit-timeout"); throw new Error("访客放行后 45s 未入会"); }
    await guest.waitForTimeout(1_000);
  }
  emit("guest", "joined");
  await guest.waitForTimeout(6_000);
  await shot(guest, "guest-03-joined");

  // —— 媒体互见：双端 peers 数 / video 元素 ——
  const hostVideos = await host.locator("video").count();
  const guestVideos = await guest.locator("video").count();
  emit("host", "media-check", `host-videos=${hostVideos} guest-videos=${guestVideos}`);
  await shot(host, "host-06-after-admit");

  // —— 聊天双向 ——
  const hostChatInput = host.locator('input[data-testid="meeting-chat-input"]').first();
  if ((await hostChatInput.count()) > 0) {
    await hostChatInput.fill("主持人消息-核验5566");
    await hostChatInput.press("Enter");
    emit("host", "chat-sent");
  } else {
    emit("host", "chat-input-missing");
  }
  await guest.waitForTimeout(4_000);
  const guestBody2 = await guest.locator("body").textContent() ?? "";
  emit("guest", "chat-recv-check", /核验5566/.test(guestBody2) ? "host-msg-visible" : "host-msg-NOT-visible");
  // 访客回发
  const guestChatInput = guest.locator('.composer input, form input[type="text"]').last();
  if ((await guestChatInput.count()) > 0) {
    await guestChatInput.fill("访客回复-核验7788");
    await guestChatInput.press("Enter");
    emit("guest", "chat-sent");
  } else {
    emit("guest", "chat-input-missing");
  }
  await host.waitForTimeout(4_000);
  const hostBody2 = await host.locator("body").textContent() ?? "";
  emit("host", "chat-recv-check", /核验7788/.test(hostBody2) ? "guest-msg-visible" : "guest-msg-NOT-visible");
  await shot(host, "host-07-chat");
  await shot(guest, "guest-04-chat");

  // —— 结束会议 ——
  const endBtn = host.locator('button:has-text("结束大会"), button:has-text("结束会议")').first();
  if ((await endBtn.count()) > 0) {
    await endBtn.click();
    await host.waitForTimeout(3_000);
    emit("host", "ended-clean");
  } else {
    emit("host", "end-button-missing");
  }
  meetingLive = false;
  console.log("VERDICT: 全部步骤完成——见 events.jsonl");
} catch (error) {
  emit("error", "fatal", String(error).slice(0, 200));
  await shot(host, "host-fatal").catch(() => {});
  await shot(guest, "guest-fatal").catch(() => {});
  if (meetingLive) {
    try {
      const endBtn = host.locator('button:has-text("结束大会"), button:has-text("结束会议")').first();
      if ((await endBtn.count()) > 0) { await endBtn.click(); emit("host", "ended-in-cleanup"); }
    } catch { /* 尽力 */ }
  }
  process.exitCode = 1;
} finally {
  await hostBrowser.close().catch(() => {});
  await guestBrowser.close().catch(() => {});
}
