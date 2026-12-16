// P1 生产验证：合成会议转写中触发浏览器断网 35s（LiveKit 全量重连，resume 失败路径），
// 核 meeting_utterance 重连后继续落库、段号连续。
// 判据：①断网前已有若干段落库 ②断网 35s+恢复后媒体重连（全量重连事件证据）
//       ③重连后的新段在 60s 内出现在 meeting_utterance ④段号序列连续（允许断网窗本身缺段）
// 安全契约：finally 尽力结束会议，孤儿房会拦发布闸。
// 用法：QA_EMAIL=... QA_PASSWORD=... node scripts/qa/verify-p1-reconnect.mjs
import { chromium } from "playwright";
import fs from "node:fs";

const BASE_URL = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
const SLUG = process.env.QA_SLUG ?? "qa-d45-live2";
const NUMBERED_WAV = process.env.NUMBERED_WAV ?? "/home/ubuntu/qa-d45/duo/numbered2.wav";
const OFFLINE_SECONDS = Number(process.env.OFFLINE_SECONDS ?? "35");
const OUT_DIR = process.env.OUT_DIR ?? `/home/ubuntu/qa-d45/p1-${Date.now()}`;
const EMAIL = process.env.QA_EMAIL, PASSWORD = process.env.QA_PASSWORD;
if (!EMAIL || !PASSWORD) { console.error("缺 QA_EMAIL/QA_PASSWORD"); process.exit(2); }

fs.mkdirSync(OUT_DIR, { recursive: true });
const eventFile = `${OUT_DIR}/events.jsonl`;
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
const emit = (side, event, detail = "") => {
  const row = JSON.stringify({ t: new Date().toISOString(), ms: Date.now(), side, event, detail });
  fs.appendFileSync(eventFile, row + "\n");
  log(`${side} ${event}${detail ? ` ${detail}` : ""}`);
};

async function queryUtterances(token, room) {
  const { Surreal } = await import("/home/ubuntu/repos/surreal-ck/node_modules/surrealdb/dist/node/index.js").catch(() => import("surrealdb"));
  const db = new Surreal();
  try {
    await db.connect("wss://data.maplayer.top/rpc", { authentication: token });
    const rows = await db.query(
      "SELECT seq, at, created_at FROM meeting_utterance WHERE note = type::record('meeting_note', $room) ORDER BY seq;",
      { room });
    return Array.isArray(rows?.[0]) ? rows[0] : rows ?? [];
  } catch (error) {
    return [{ error: String(error).slice(0, 160) }];
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function main() {
  let roomId = "";
  let ended = false;
  const browser = await chromium.launch({
    headless: true,
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required", `--use-file-for-fake-audio-capture=${NUMBERED_WAV}`],
  });
  const context = await browser.newContext({ locale: "zh-CN", permissions: ["camera", "microphone"] });
  await context.addInitScript(() => { window.confirm = () => true; });
  const page = await context.newPage();
  page.on("response", async (res) => {
    const url = res.url();
    if (url.endsWith("/api/meeting/sfu/rooms") && res.request().method() === "POST") {
      try { roomId = JSON.parse(await res.text()).id ?? roomId; emit("host", "room-created", `room=${roomId}`); } catch { /* 非创建 */ }
    }
    if (url.includes("/api/meeting/sfu/rooms/") && res.request().method() !== "GET") {
      emit("host", "api-write", `${res.request().method()} ${res.status()} ${url.split("/rooms/")[1]?.slice(0, 80) ?? ""}`);
    }
    if (res.status() === 403) emit("host", "http-403", url.slice(0, 120));
  });
  try {
    // —— 登录 ——
    await page.goto(`${BASE_URL}/auth/login`, { waitUntil: "domcontentloaded" });
    const deadline = Date.now() + 90_000;
    for (;;) {
      let done = false;
      for (const frame of page.frames()) {
        const input = frame.locator('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]').first();
        if ((await input.count()) > 0) {
          await input.fill(EMAIL);
          await frame.locator('input[type="password"]').first().fill(PASSWORD);
          await frame.locator('button[type="submit"], button:has-text("登录"), button:has-text("继续")').first().click();
          done = true; break;
        }
      }
      if (done) break;
      if (Date.now() > deadline) throw new Error("登录表单未出现");
      await page.waitForTimeout(800);
    }
    await page.waitForURL((url) => url.hostname === new URL(BASE_URL).hostname, { timeout: 60_000 });
    await page.waitForTimeout(4_000);
    emit("harness", "logged-in");

    // —— 建会 ——
    await page.goto(`${BASE_URL}/w/${encodeURIComponent(SLUG)}/meeting`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5_000);
    await page.locator('button:has-text("创建或加入私有大会")').first().dispatchEvent("click");
    await page.waitForTimeout(3_000);
    await page.locator('button:has-text("创建私有大会")').first().dispatchEvent("click");
    const joinDeadline = Date.now() + 60_000;
    for (;;) {
      const body = await page.locator("body").textContent() ?? "";
      if (/已连接 · 私有媒体/.test(body)) break;
      if (Date.now() > joinDeadline) throw new Error("60s 内未入会");
      await page.waitForTimeout(1_000);
    }
    emit("host", "joined", `room=${roomId}`);
    await page.locator('button:has-text("开启麦克风")').first().dispatchEvent("click").catch(() => undefined);
    await page.waitForTimeout(1_000);

    // —— 开转写 ——
    await page.locator('button:has-text("开启实时转写")').first().dispatchEvent("click");
    const trDeadline = Date.now() + 25_000;
    for (;;) {
      if ((await page.locator('button:has-text("停止实时转写")').count()) > 0) break;
      if (Date.now() > trDeadline) throw new Error("转写 25s 未激活");
      await page.waitForTimeout(1_000);
    }
    emit("host", "transcription-started");
    const token = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));

    // —— 基线：等至少 2 段落库（每段约 10s）——
    log("基线落库观察中（约 40s）");
    let baseline = [];
    const baseDeadline = Date.now() + 90_000;
    for (;;) {
      baseline = await queryUtterances(token, roomId);
      if (Array.isArray(baseline) && baseline.filter((r) => r.seq).length >= 2) break;
      if (Date.now() > baseDeadline) { emit("harness", "baseline-timeout", JSON.stringify(baseline).slice(0, 200)); break; }
      await page.waitForTimeout(8_000);
    }
    const baseSeqs = baseline.filter((r) => r.seq).map((r) => r.seq);
    emit("harness", "baseline", `seqs=${JSON.stringify(baseSeqs)}`);

    // —— 断网 35s 触发全量重连 ——
    emit("harness", "offline-start", `seconds=${OFFLINE_SECONDS}`);
    await context.setOffline(true);
    await page.waitForTimeout(OFFLINE_SECONDS * 1_000);
    await context.setOffline(false);
    emit("harness", "offline-end");
    // 观察重连表现：媒体状态与「纪要记录已中断」提示
    await page.waitForTimeout(3_000);
    const midBody = await page.locator("body").textContent().catch(() => "") ?? "";
    emit("harness", "mid-state", /纪要记录已中断/.test(midBody) ? "interrupted-banner-visible" : "no-banner");

    // —— 恢复观察：重连后段是否继续落库（约 90s 窗）——
    let finalRows = [];
    const recoverDeadline = Date.now() + 120_000;
    let reconnectedSeen = false;
    for (;;) {
      const body = await page.locator("body").textContent().catch(() => "") ?? "";
      if (/已连接 · 私有媒体/.test(body) && !reconnectedSeen) { reconnectedSeen = true; emit("host", "media-reconnected"); }
      finalRows = await queryUtterances(token, roomId);
      const seqs = finalRows.filter((r) => r.seq).map((r) => r.seq);
      const maxBase = Math.max(0, ...baseSeqs);
      if (seqs.some((s) => s > maxBase)) {
        emit("harness", "post-reconnect-persisted", `seqs=${JSON.stringify(seqs)}`);
        break;
      }
      if (Date.now() > recoverDeadline) {
        emit("harness", "post-reconnect-TIMEOUT", `seqs=${JSON.stringify(seqs)}`);
        break;
      }
      await page.waitForTimeout(10_000);
    }
    // 再补一轮采样拿完整时间线
    await page.waitForTimeout(20_000);
    const finalRows2 = await queryUtterances(token, roomId);
    fs.writeFileSync(`${OUT_DIR}/utterances-final.json`, JSON.stringify(finalRows2, null, 2));
    emit("harness", "final-rows", `count=${finalRows2.filter?.((r) => r.seq)?.length ?? "err"}`);

    // —— 收尾：结束会议 ——
    const endButton = page.locator('button:has-text("结束大会"), button:has-text("结束会议")').first();
    if ((await endButton.count()) > 0) {
      await endButton.dispatchEvent("click");
      await page.waitForTimeout(4_000);
      ended = true;
      emit("host", "ended", `room=${roomId}`);
    }
  } catch (error) {
    emit("harness", "fatal", String(error).slice(0, 200));
    try {
      const endButton = page.locator('button:has-text("结束大会"), button:has-text("结束会议")').first();
      if ((await endButton.count()) > 0) { await endButton.dispatchEvent("click"); await page.waitForTimeout(3_000); emit("host", "ended-in-cleanup"); }
    } catch { /* 清理尽力 */ }
    throw error;
  } finally {
    await browser.close().catch(() => undefined);
    log(`P1-VERIFY done room=${roomId} ended=${ended} out=${OUT_DIR}`);
  }
}
await main();
