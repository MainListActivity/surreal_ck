// 双人会议验收分析：从 events.jsonl + transcript.json 计算 dot 六条判据的可自动部分。
// 用法：node scripts/qa/duo-analyze.mjs <outdir>
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) { console.error("用法：node duo-analyze.mjs <outdir>"); process.exit(2); }
const events = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const transcript = fs.existsSync(path.join(dir, "transcript.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf8")) : [];

const DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// 从转写文本提取段号：「现在是第X段语音测试」X 为中文数字（支持十/百组合与逐位数字两种 ASR 产出）。
function extractNumbers(text) {
  const out = [];
  const m = text.replace(/\s+/g, "").match(/第([零一二两三四五六七八九十百零0-9]+)段/);
  if (!m) return out;
  const s = m[1];
  if (/^[0-9]+$/.test(s)) { out.push(Number(s)); return out; }
  // 中文数字解析：先按正规语法（X十Y / X百Y），失败则按逐位拼接。
  const chars = [...s].map((c) => DIGITS[c] ?? (c === "十" ? "十" : c === "百" ? "百" : null));
  if (chars.every((c) => c !== null)) {
    if (!s.includes("十") && !s.includes("百")) {
      out.push(Number([...s].map((c) => DIGITS[c]).join("")));
      return out;
    }
    let total = 0, section = 0, number = 0;
    for (const c of s) {
      if (c === "十") { section = (number || 1) * 10; total += section; number = 0; }
      else if (c === "百") { section = (number || 1) * 100; total += section; number = 0; }
      else number = DIGITS[c] ?? 0;
    }
    out.push(total + number);
  }
  return out;
}

// —— 判据①②：重连时长与 403 ——
const reconnects = events.filter((e) => e.event === "media-reconnected");
const disconnects = events.filter((e) => e.event === "media-disconnect");
const forbidden = events.filter((e) => e.event === "http-403");
// 结束后 teardown 期 403（结束会议后生灭的 transcript/信令轮询）不算违例——以 end-clicked/ended 分界。
const endMs = (events.find((e) => e.event === "ended") ?? events.find((e) => e.event?.startsWith("end-clicked")))?.ms ?? Infinity;
const preEndForbidden = forbidden.filter((e) => e.ms < endMs - 2000);

// —— 判据⑤：转写段号覆盖与缺段 ——
const numbered = transcript.flatMap((seg) => extractNumbers(seg.text).map((n) => ({ n, time: seg.time, text: seg.text })));
const seen = new Set(numbered.map((x) => x.n));
const max = Math.max(0, ...seen);
const missing = [];
for (let n = 1; n <= max; n++) if (!seen.has(n)) missing.push(n);

// —— 判据③⑥输入：房间与名册事件 ——
const roomCreated = events.find((e) => e.event === "room-created")?.detail ?? "";
const joined = events.filter((e) => e.event === "joined");

console.log(JSON.stringify({
  criteria: {
    reconnect: {
      count: reconnects.length,
      maxSeconds: reconnects.length ? Math.max(...reconnects.map((e) => Number(e.detail.match(/after=([0-9.]+)/)?.[1] ?? 999))) : null,
      events: reconnects.map((e) => `${e.side}@${e.t} ${e.detail}`),
      disconnectCount: disconnects.length,
    },
    forbidden403: {
      preEndCount: preEndForbidden.length,
      totalCount: forbidden.length,
      preEnd: preEndForbidden.map((e) => `${e.side} ${e.detail.slice(0, 100)}`),
    },
    roomIdentity: { created: roomCreated, joins: joined.map((e) => `${e.side} ${e.detail}`) },
    transcription: {
      segments: transcript.length,
      numberedFound: numbered.length,
      maxNumber: max || null,
      missingNumbers: missing,
      sample: numbered.slice(0, 5).map((x) => `#${x.n} ${x.time} 「${x.text}」`),
    },
    endEvidence: events.filter((e) => /end|terminat/.test(e.event)).map((e) => `${e.side} ${e.event} ${e.detail}`.trim()),
  },
}, null, 2));
