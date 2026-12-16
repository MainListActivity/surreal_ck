// #557 主持人侧：建可邀请访客会议 → 生成链接写文件 → 保持在线 → 听 control 文件指令
// control: /home/ubuntu/qa-d45/guest-control 写入 "admit" 则点放行；写 "chat" 发测试消息；"screenshot" 截图
import { chromium } from "playwright";
import { execSync as execSyncOrig } from "node:child_process";
import fs from "node:fs";
const OUT = `/home/ubuntu/qa-d45/guest557/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const LINK_FILE = "/home/ubuntu/qa-d45/freeze-link.txt";
const CONTROL = "/home/ubuntu/qa-d45/freeze-control";
const STATUS = "/home/ubuntu/qa-d45/freeze-status.txt";
try { fs.unlinkSync(CONTROL); } catch {}
const log = (...a) => { const line = [new Date().toISOString().slice(11, 19), ...a].join(" "); console.log(line); fs.appendFileSync(STATUS, line + "\n"); };
fs.writeFileSync(STATUS, "");
const chromePidsBefore = new Set(execSyncOrig("pgrep -f \"chrome.*--headless\" || true").toString().trim().split("\n").filter(Boolean));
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
// 冻结-恢复探针：20 秒稳定基线 → SIGSTOP 整树 60 秒（越过 45s 租约必被 prune）→ 恢复后观察 90 秒
import { execSync } from "node:child_process";
const descendants = (pid) => {
  try {
    const kids = execSync(`ps -eo pid,ppid | awk -v p="${pid}" '$2==p{print $1}'`).toString().trim().split("\n").filter(Boolean);
    return [...kids, ...kids.flatMap(descendants)];
  } catch { return []; }
};
await page.waitForTimeout(15_000);
log("baseline-stable");
const after = execSyncOrig("pgrep -f \"chrome.*--headless\" || true").toString().trim().split("\n").filter(Boolean);
const all = after.filter((p) => !chromePidsBefore.has(p));
log("freeze-pids:", all.join(","));
for (const p of all) try { process.kill(Number(p), "SIGSTOP"); } catch (e) { log("stop-fail:", p); }
const t0 = Date.now();
await page.waitForTimeout(60_000).catch(() => {});
// 注意：page.waitForTimeout 本身也被冻结——用真实时钟对齐
const frozenFor = Math.round((Date.now() - t0) / 1000);
for (const p of all) try { process.kill(Number(p), "SIGCONT"); } catch {}
log("resumed-after-s:", frozenFor);
for (let i = 0; i < 9; i++) {
  await new Promise((r) => setTimeout(r, 10_000));
  const t = await page.evaluate(() => document.body.innerText).catch(() => "");
  const inMeeting = t.includes("结束会议");
  const ended = t.includes("已结束") || t.includes("联系会议主持人");
  log(`probe-t+${(i + 1) * 10}s in-meeting=${inMeeting} ended=${ended}`);
  if (i === 4 || i === 8) await page.screenshot({ path: `${OUT}/probe-${i}.png` }).catch(() => {});
}
log("freeze-test-done");
await page.screenshot({ path: `${OUT}/final.png` }).catch(() => {});
process.exit(0);
