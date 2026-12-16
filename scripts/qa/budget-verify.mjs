// 会议请求预算生产实测：主持人（member）+ 成员2（member）+ 访客（guest）3 人会议。
// 计量：①服务端写频率——meeting_v2_room revision 增量（每次心跳 CAS 写 revision+=1，无需 SSH）
//       ②客户端精确计数——注入 fetch 包装按端点统计
//       ③音频字节取证——主持人 getStats inbound-rtp audio bytesReceived
// 10 分钟内自动收场（结束会议）。控制文件：bv-control 写 "end" 提前收场。
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";

const OUT = `/home/ubuntu/qa-d45/budget/${Date.now()}`;
fs.mkdirSync(OUT, { recursive: true });
const STATUS = "/home/ubuntu/qa-d45/bv-status.txt";
const CONTROL = "/home/ubuntu/qa-d45/bv-control";
try { fs.unlinkSync(CONTROL); } catch {}
const log = (...a) => {
  const line = [new Date().toISOString().slice(11, 19), ...a].join(" ");
  console.log(line);
  fs.appendFileSync(STATUS, line + "\n");
};
fs.writeFileSync(STATUS, "");
const DURATION_MS = 8.5 * 60_000; // 会议主体时长，收场含在 10 分钟内

// ---- 注入脚本：fetch 计数 + getStats 采集 + 假媒体 ----
const INIT = `(() => {
  window.__reqCount = {};
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    try {
      const url = String(args[0]?.url ?? args[0]);
      const m = url.match(/\\/api\\/meeting\\/v2\\/(member|guest)/);
      if (m) {
        let op = "unknown";
        try { op = JSON.parse(args[1]?.body ?? "{}").op ?? "unknown"; } catch {}
        const key = m[1] + ":" + op;
        window.__reqCount[key] = (window.__reqCount[key] ?? 0) + 1;
      }
    } catch {}
    return origFetch.apply(this, args);
  };
  window.__mbPCs = [];
  const OrigPC = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...args) {
    const pc = new OrigPC(...args);
    window.__mbPCs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = OrigPC.prototype;
  window.__mbSample = async () => {
    const out = [];
    for (const pc of window.__mbPCs) {
      try {
        const stats = await pc.getStats();
        const row = { audio: 0, video: 0, state: pc.connectionState };
        stats.forEach((s) => {
          if (s.type === "inbound-rtp") {
            if (s.kind === "audio" || s.mediaType === "audio") row.audio += s.bytesReceived || 0;
            if (s.kind === "video" || s.mediaType === "video") row.video += s.bytesReceived || 0;
          }
        });
        out.push(row);
      } catch {}
    }
    return out;
  };
})();`;

async function login(page, email, password) {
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
    if (Date.now() > deadline) throw new Error("login timeout");
    await page.waitForTimeout(700);
  }
  await page.waitForURL((u) => u.hostname === "l.maplayer.top", { timeout: 60_000 });
}

const browser = await chromium.launch({ headless: true, args: [
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
] });

// ---- 主持人 ----
const hostCtx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1400, height: 900 }, permissions: ["microphone", "camera"] });
const host = await hostCtx.newPage();
await host.addInitScript(INIT);
host.on("response", (r) => { if (r.status() >= 400) log("host-http-" + r.status() + ":", r.url().slice(60, 150)); });
log("host-login");
await login(host, process.env.QA_EMAIL, process.env.QA_PASSWORD);
await host.goto("https://l.maplayer.top/w/qa-d45-live2/meeting", { waitUntil: "domcontentloaded" });
await host.waitForTimeout(5_000);
const createBtn = host.locator('button[data-testid="meeting-create-guest"]').first();
if ((await createBtn.count()) === 0) { log("no-create-btn"); process.exit(2); }
await createBtn.click();
await host.waitForTimeout(4_000);
await host.locator('button[data-testid="prejoin-enter"], button:has-text("入会")').first().click();
await host.waitForTimeout(5_000);
// v2 会议成员入会需主持人明确邀请——勾选 vo-member 并发送邀请
await host.waitForTimeout(3_000);
try {
  const invited = await host.evaluate(() => {
    const labels = [...document.querySelectorAll("label")].filter((l) => /vo-member|vomember/i.test(l.textContent ?? ""));
    const target = labels[0]?.querySelector('input[type="checkbox"]') ?? document.querySelector('input[type="checkbox"]');
    if (!target) return "no-checkbox";
    if (!target.checked) target.click();
    return "checked";
  });
  log("invite-checkbox:", invited);
  await host.waitForTimeout(600);
  const sendBtn = host.locator('button:has-text("邀请"), button:has-text("发送")').first();
  if ((await sendBtn.count()) > 0) {
    await sendBtn.click();
    log("invite-sent");
    await host.waitForTimeout(2_000);
  } else log("no-invite-btn");
} catch (e) { log("invite-err", String(e).slice(0, 90)); }
const toggle = host.locator('button:has-text("允许外部访客")').first();
if ((await toggle.count()) > 0) await toggle.click();
await host.waitForTimeout(4_000);
const linkInput = host.locator('input[readonly]').first();
let guestLink = (await linkInput.count()) > 0 ? await linkInput.inputValue() : "";
if (!guestLink) {
  const t = await host.evaluate(() => document.body.innerText);
  guestLink = t.match(/https?:\/\/[^\s]*meeting\/guest[^\s]*/)?.[0] ?? "";
}
if (!guestLink) { log("no-guest-link"); process.exit(3); }
fs.writeFileSync("/home/ubuntu/qa-d45/bv-link.txt", guestLink);
// 会议号（member join 用）：从主持人 URL 或页面取 V2 码
await host.waitForTimeout(3_000);
const bodyText = await host.evaluate(() => document.querySelector('[data-testid="meeting-code"]')?.textContent ?? document.body.innerText);
const code = bodyText.match(/V2[0-9A-F]{64}/)?.[0] ?? "";
const roomHex = guestLink.split("#")[1]?.split(".")[1] ?? "";
fs.writeFileSync("/home/ubuntu/qa-d45/bv-room.txt", roomHex);
log("meeting-ready code:", code.slice(0, 14) + "…", "room:", roomHex.slice(0, 10));
log("guest-link-ready");

// ---- 成员2（vo-member，member 路径第二端）----
const MEMBER2_EMAIL = process.env.QA_MEMBER2_EMAIL ?? "qa-vo-member@qa.maplayer.top";
const member2Ctx = await browser.newContext({ locale: "zh-CN", viewport: { width: 1200, height: 800 }, permissions: ["microphone", "camera"] });
const member2 = await member2Ctx.newPage();
await member2.addInitScript(INIT);
member2.on("response", (r) => { if (r.status() >= 400) log("m2-http-" + r.status() + ":", r.url().slice(60, 150)); });
log("member2-login");
await login(member2, MEMBER2_EMAIL, process.env.QA_MEMBER2_PASSWORD);
await member2.goto("https://l.maplayer.top/w/qa-d45-live2/meeting", { waitUntil: "domcontentloaded" });
await member2.waitForTimeout(5_000);
if (!code) {
  log("member2-no-code-fallback-active-list");
  const inviteBtn = member2.locator('.invites li button').first();
  if ((await inviteBtn.count()) > 0) await inviteBtn.click();
} else {
  await member2.locator('input[data-testid="meeting-code-input"]').fill(code);
  await member2.locator('button[data-testid="meeting-join"]').click();
}
await member2.waitForTimeout(3_000);
const m2enter = member2.locator('button[data-testid="prejoin-enter"]').first();
if ((await m2enter.count()) > 0) {
  await m2enter.click();
  log("member2-entered");
} else log("member2-no-prejoin-enter");
await member2.waitForTimeout(5_000);
const m2inroom = await member2.evaluate(() => !!document.querySelector('[data-testid="meeting-room"]'));
log("member2-inroom:", m2inroom);

// ---- 访客：CDP chrome + 真实鼠标过 Turnstile（坐标由 CDP rect 计算经 control 文件回传）----
// 编排器只负责起浏览器与状态机；Turnstile 的物理点击由外部 xdotool 驱动（见 bv-coords 文件）。
const guestPort = 9333;
const chromeBin = "/opt/.devin/chrome/chrome/linux-156.0.8078.47/chrome-linux64/chrome";
const guestProfile = "/tmp/bv-guest-profile";
fs.rmSync(guestProfile, { recursive: true, force: true });
const guestProc = spawn(chromeBin, [
  `--user-data-dir=${guestProfile}`, `--remote-debugging-port=${guestPort}`,
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--disable-infobars", "--no-first-run", "--window-position=1500,80", "--window-size=950,1000",
  guestLink,
], { detached: true, stdio: "ignore" });
guestProc.unref();
log("guest-chrome-launched pid", guestProc.pid);
let guestPage = null;
for (let i = 0; i < 30; i++) {
  try {
    const gbrowser = await chromium.connectOverCDP(`http://localhost:${guestPort}`);
    const ctxs = gbrowser.contexts();
    for (const c of ctxs) for (const p of c.pages()) {
      if (p.url().includes("meeting/guest")) { guestPage = p; break; }
    }
    if (guestPage) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 1_000));
}
if (!guestPage) log("guest-cdp-attach-failed（访客缺席，成员两端仍计量）");
else {
  log("guest-cdp-attached");
  // 等 Turnstile iframe，输出其 rect 供 xdotool 点击
  try {
    for (let i = 0; i < 45; i++) {
      const rect = await guestPage.evaluate(() => {
        const ifr = document.querySelector("iframe");
        if (!ifr) return null;
        const r = ifr.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, dpr: window.devicePixelRatio };
      }).catch(() => null);
      if (rect && rect.w > 100) {
        fs.writeFileSync("/home/ubuntu/qa-d45/bv-coords", JSON.stringify(rect));
        log("turnstile-rect-written");
        break;
      }
      await guestPage.waitForTimeout(1_000);
    }
  } catch (e) { log("rect-err", String(e).slice(0, 80)); }
}

// ---- 访客状态机：等 Turnstile 成功 → 填名 → 进等候室；主持人在主循环自动放行 ----
async function guestFlow() {
  if (!guestPage) return;
  try {
    // 等 turnstile token（hidden input 或 iframe 内 Success；iframe 内容读不到时靠后续等待室文本兜底）
    for (let i = 0; i < 90; i++) {
      const passed = await guestPage.evaluate(() => {
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        return !!(inp && inp.value);
      }).catch(() => false);
      if (passed) { log("guest-turnstile-token-present at +" + i + "s"); break; }
      await guestPage.waitForTimeout(1_000);
    }
    log("guest-turnstile-wait-done");
    // 姓名是表单里第一个非 password 的文本输入（访问码为 password 型且默认邀请为空）
    const filled = await guestPage.evaluate(() => {
      const inputs = [...document.querySelectorAll("form input")].filter((el) => el.type !== "password" && el.type !== "hidden");
      if (!inputs.length) return false;
      inputs[0].focus();
      inputs[0].value = "Budget Probe";
      inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }).catch(() => false);
    if (!filled) {
      const nameInput = guestPage.locator("form input").first();
      if ((await nameInput.count()) > 0) await nameInput.fill("Budget Probe");
    }
    log("guest-name-filled:", filled);
    await guestPage.waitForTimeout(500);
    // 进入等候室按钮：可能文案多种，逐个尝试，点完验证等候室/已加入文本出现
    for (const sel of ['button[type="submit"]', 'button:has-text("Enter")', 'button:has-text("进入")', 'button:has-text("加入")']) {
      const btn = guestPage.locator(sel).first();
      if ((await btn.count()) > 0) {
        await btn.click().catch(() => undefined);
        await guestPage.waitForTimeout(2_500);
        const progressed = await guestPage.evaluate(() => /waiting|等候|joined|加入/.test(document.body.innerText)).catch(() => false);
        if (progressed) { log("guest-entered-waiting via", sel); break; }
      }
    }
    // 等入会后开媒体
    for (let i = 0; i < 90; i++) {
      const joined = await guestPage.evaluate(() => document.body.innerText.includes("joined the meeting") || document.body.innerText.includes("已加入")).catch(() => false);
      if (joined) break;
      await guestPage.waitForTimeout(1_000);
    }
    log("guest-joined-attempt-media");
    for (const label of ["Unmute microphone", "开启麦克风", "取消静音"]) {
      const b = guestPage.locator(`button:has-text("${label}")`).first();
      if ((await b.count()) > 0) { await b.click(); log("guest-mic-on"); break; }
    }
    await guestPage.waitForTimeout(1_000);
    for (const label of ["Turn on camera", "开启摄像头"]) {
      const b = guestPage.locator(`button:has-text("${label}")`).first();
      if ((await b.count()) > 0) { await b.click(); log("guest-camera-on"); break; }
    }
  } catch (e) { log("guest-flow-err", String(e).slice(0, 120)); }
}
void guestFlow();

// ---- 主循环：自动放行 + 计量采样 + 计时收场 ----
const startedAt = Date.now();
fs.writeFileSync("/home/ubuntu/qa-d45/bv-started", new Date().toISOString());
let lastCount = "0";
let endRequested = false;
let lastAudio = 0;
while (Date.now() - startedAt < DURATION_MS && !endRequested) {
  await host.waitForTimeout(5_000);
  try {
    const t = await host.evaluate(() => document.body.innerText);
    const m = t.match(/(\d+)\s*人正在等候/);
    const cnt = m ? m[1] : "0";
    if (cnt !== "0" && cnt !== lastCount) {
      log("waiting-count:", cnt);
      const admitBtn = host.locator('button:has-text("放行")').first();
      if ((await admitBtn.count()) > 0) { await admitBtn.click(); log("auto-admitted"); }
    }
    lastCount = cnt;
    if (fs.existsSync(CONTROL)) {
      const cmd = fs.readFileSync(CONTROL, "utf8").trim();
      fs.unlinkSync(CONTROL);
      log("control:", cmd);
      if (cmd === "end") endRequested = true;
    }
  } catch (e) { log("loop-err:", String(e).slice(0, 90)); }
}
log("meeting-phase-done");

// ---- 收场前采样 ----
async function sampleCounts(page, tag) {
  try {
    const counts = await page.evaluate(() => window.__reqCount ?? {});
    const stats = await page.evaluate(() => window.__mbSample ? window.__mbSample() : []);
    log(tag + "-reqcount:", JSON.stringify(counts));
    log(tag + "-mediastats:", JSON.stringify(stats));
    return counts;
  } catch (e) { log(tag + "-sample-err", String(e).slice(0, 80)); return {}; }
}
await sampleCounts(host, "host");
await sampleCounts(member2, "member2");
if (guestPage) await sampleCounts(guestPage, "guest");
// 音频字节连续增长证据：补采两次间隔 10s
const s1 = await host.evaluate(() => window.__mbSample()).catch(() => []);
await host.waitForTimeout(10_000);
const s2 = await host.evaluate(() => window.__mbSample()).catch(() => []);
log("audio-bytes-pair:", JSON.stringify(s1), "→", JSON.stringify(s2));
await host.screenshot({ path: `${OUT}/host-final.png` });
log("screenshot:", `${OUT}/host-final.png`);

// 结束会议（主持人）
try {
  const endBtn = host.locator('button:has-text("结束会议")').first();
  if ((await endBtn.count()) > 0) {
    await endBtn.click();
    await host.waitForTimeout(1_500);
    const confirm = host.locator('button:has-text("确认"), button:has-text("结束")').first();
    if ((await confirm.count()) > 0) await confirm.click();
    log("meeting-ended-by-host");
  } else {
    const leave = host.locator('button:has-text("离开")').first();
    if ((await leave.count()) > 0) await leave.click();
    log("host-left-noend");
  }
} catch (e) { log("end-err", String(e).slice(0, 80)); }
try { guestProc.kill(); } catch {}
await browser.close();
log("verify-done");
