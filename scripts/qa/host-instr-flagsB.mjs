// #557 主持人侧：建可邀请访客会议 → 生成链接写文件 → 保持在线 → 听 control 文件指令
// control: /home/ubuntu/qa-d45/guest-control 写入 "admit" 则点放行；写 "chat" 发测试消息；"screenshot" 截图
import { chromium } from "playwright";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/host-instr/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const LINK_FILE = "/home/ubuntu/qa-d45/instrB-link.txt";
const CONTROL = "/home/ubuntu/qa-d45/instrB-control";
const STATUS = "/home/ubuntu/qa-d45/instrB-status.txt";
try { fs.unlinkSync(CONTROL); } catch {}
const log = (...a) => { const line = [new Date().toISOString().slice(11, 19), ...a].join(" "); console.log(line); fs.appendFileSync(STATUS, line + "\n"); };
fs.writeFileSync(STATUS, "");
const browser = await chromium.launch({ headless: true, args: [
  "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
] });
const ctx = await browser.newContext({
  locale: "zh-CN", viewport: { width: 1400, height: 900 },
  permissions: ["microphone", "camera"],
});
const page = await ctx.newPage();
// 心跳仪表：fetch 包裹记录 meeting-v2 RPC 的开始/完成/耗时/失败，供 45s+ 空窗归因
await page.addInitScript(() => {
  const origFetch = window.fetch;
  window.__hbLog = [];
  window.fetch = async (...args) => {
    const url = String(args[0]?.url ?? args[0] ?? "");
    if (!url.includes("/api/meeting/v2/")) return origFetch(...args);
    const t0 = performance.now();
    const rec = { op: url.split("/").pop(), t0: Math.round(t0), wall: Date.now() };
    window.__hbLog.push(rec);
    if (window.__hbLog.length > 4000) window.__hbLog.splice(0, 1000);
    try {
      const res = await origFetch(...args);
      rec.ms = Math.round(performance.now() - t0);
      rec.status = res.status;
      return res;
    } catch (e) {
      rec.ms = Math.round(performance.now() - t0);
      rec.err = String(e).slice(0, 80);
      throw e;
    }
  };
  // 页面级活性探针：每秒一跳，冻结时停跳
  window.__tick = 0;
  setInterval(() => { window.__tick++; }, 1000);
});
// 假媒体流
await page.addInitScript(() => {
  const canvas = document.createElement("canvas");
  canvas.width = 640; canvas.height = 480;
  const stream = canvas.captureStream ? canvas.captureStream(10) : null;
  const fake = () => {
    if (stream) {
      const ctx2 = canvas.getContext("2d");
      ctx2.fillStyle = "#444"; ctx2.fillRect(0, 0, 640, 480);
    }
    return Promise.resolve(stream);
  };
  if (navigator.mediaDevices) {
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (stream) return stream;
      throw new Error("no fake");
    };
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: "videoinput", deviceId: "fake-cam", label: "fake-cam", groupId: "g" },
      { kind: "audioinput", deviceId: "fake-mic", label: "fake-mic", groupId: "g" },
    ];
  }
});
page.on("console", (m) => { if (m.type() === "error") log("console-err:", m.text().slice(0, 110)); });
page.on("response", (r) => { if (r.status() >= 400) log("http-" + r.status() + ":", r.url().slice(0, 140)); });
page.on("websocket", (ws) => {
  ws.on("close", () => log("ws-closed:", ws.url().slice(0, 100)));
  ws.on("socketerror", (e) => log("ws-error:", String(e).slice(0, 100)));
});
page.on("pageerror", (e) => log("pageerror:", String(e).slice(0, 110)));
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
await page.goto("https://l.maplayer.top/w/qa-d45-live2/meeting", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(5_000);
// 建可邀请访客会议
const createBtn = page.locator('button[data-testid="meeting-create-guest"]').first();
if ((await createBtn.count()) === 0) { log("no-guest-create-btn"); process.exit(2); }
await createBtn.click();
await page.waitForTimeout(4_000);
// 入会
const joinBtn = page.locator('button:has-text("入会")').first();
await joinBtn.click();
await page.waitForTimeout(6_000);
// 生成访客链接：外部访客与等候室 panel → 允许外部访客并生成链接
const panelToggle = page.locator('button:has-text("允许外部访客")').first();
if ((await panelToggle.count()) > 0) await panelToggle.click();
await page.waitForTimeout(4_000);
const linkInput = page.locator('input[readonly]').first();
let guestLink = "";
if ((await linkInput.count()) > 0) guestLink = await linkInput.inputValue();
if (!guestLink) {
  // 退化：面板原文找 URL
  const t = await page.evaluate(() => document.body.innerText);
  const m = t.match(/https?:\/\/[^\s]*meeting\/guest[^\s]*/);
  guestLink = m ? m[0] : "";
}
if (!guestLink) { log("no-guest-link"); await page.screenshot({ path: `${OUT}/h0-nolink.png` }); process.exit(3); }
fs.writeFileSync(LINK_FILE, guestLink);
log("guest-link-ready");
await page.screenshot({ path: `${OUT}/h1-inmeeting.png` });
// 主循环：监听 control 指令 + 等候人数变化 + 聊天消息
let lastCount = "";
let lastChat = "";
for (let i = 0; i < 4300; i++) { // 最长 ~6 小时
  await page.waitForTimeout(5_000);
  try {
    const t = await page.evaluate(() => document.body.innerText);
    const m = t.match(/(\d+)\s*人正在等候/);
    const cnt = m ? m[1] : "0";
    if (cnt !== lastCount) { log("waiting-count:", cnt); lastCount = cnt; }
    const health = await page.evaluate(() => {
      const hb = (window.__hbLog ?? []).filter((r) => r.status !== undefined || r.err);
      const last = hb[hb.length - 1];
      const pend = (window.__hbLog ?? []).filter((r) => r.status === undefined && !r.err).length;
      return { tick: window.__tick ?? -1, hbCount: hb.length, pending: pend,
        lastMs: last?.ms ?? -1, lastStatus: last?.status ?? 0, lastErr: last?.err ?? "", lastAgo: last ? Date.now() - last.wall - (last.ms ?? 0) : -1 };
    }).catch(() => null);
    if (health) {
      fs.appendFileSync("/home/ubuntu/qa-d45/instrB-health.log", JSON.stringify({ t: Date.now(), ...health }) + "\n");
      if (health.lastAgo > 15000) log("hb-gap-warn:", health.lastAgo, "pending:", health.pending);
    }
    const chat = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="meeting-chat"]');
      return list ? list.innerText : "";
    });
    if (chat && chat !== lastChat) { log("chat-visible:", JSON.stringify(chat.slice(0, 200))); lastChat = chat; }
    if (fs.existsSync(CONTROL)) {
      const cmd = fs.readFileSync(CONTROL, "utf8").trim();
      fs.unlinkSync(CONTROL);
      log("control-cmd:", cmd);
      if (cmd === "admit") {
        const admitBtn = page.locator('button:has-text("放行")').first();
        if ((await admitBtn.count()) > 0) { await admitBtn.click(); log("admitted"); }
        else log("no-admit-btn");
        await page.waitForTimeout(3_000);
        await page.screenshot({ path: `${OUT}/h2-admit.png` });
      } else if (cmd === "media-on") {
        for (const tid of ["room-mic", "room-camera"]) {
          const btn = page.locator(`button[data-testid="${tid}"]`).first();
          if ((await btn.count()) > 0) {
            const on = await btn.evaluate((el) => el.classList.contains("on"));
            if (!on) { await btn.click(); log("media-on-click:", tid); await page.waitForTimeout(800); }
            else log("media-already-on:", tid);
          } else log("no-media-btn:", tid);
        }
        await page.screenshot({ path: `${OUT}/h-media.png` });
      } else if (cmd === "chat") {
        const chatInput = page.locator('input[data-testid="meeting-chat-input"], input[placeholder*="消息"], input[placeholder*="聊天"]').first();
        if ((await chatInput.count()) > 0) {
          await chatInput.fill("主持人测试消息 " + new Date().toISOString().slice(11, 19));
          await chatInput.press("Enter");
          log("chat-sent");
        } else log("no-chat-input");
      } else if (cmd === "dump-hb") {
        const hb = await page.evaluate(() => window.__hbLog ?? []);
        fs.writeFileSync(`${OUT}/hblog.json`, JSON.stringify(hb));
        log("hb-dumped:", hb.length);
      } else if (cmd.startsWith("screenshot")) {
        await page.screenshot({ path: `${OUT}/h3-${Date.now()}.png` });
        log("shot-taken");
      } else if (cmd === "end") {
        log("end-requested");
        break;
      }
    }
  } catch (e) { log("loop-err:", String(e).slice(0, 100)); }
}
// 收尾：长守版本不主动结束会议，仅在 control 明确要求时
const shouldEnd = fs.existsSync("/home/ubuntu/qa-d45/guest-end-please");
if (!shouldEnd) { log("host-script-done-noend"); await browser.close(); process.exit(0); }
try {
  const endBtn = page.locator('button:has-text("结束会议"), button:has-text("离开")').first();
  if ((await endBtn.count()) > 0) await endBtn.click();
  await page.waitForTimeout(2_000);
  const confirm = page.locator('button:has-text("确认"), button:has-text("结束")').first();
  if ((await confirm.count()) > 0) await confirm.click();
  log("meeting-ended");
} catch (e) { log("end-err:", String(e).slice(0, 80)); }
await page.screenshot({ path: `${OUT}/h9-final.png` });
await browser.close();
log("host-script-done");
