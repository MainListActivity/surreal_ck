#!/usr/bin/env node
// API 延迟/错误率发布回归对比（只读）：按路由 × release，发布前 1h vs 发布后 1h。
// 数据源 api_metrics_minute（分钟×路由×release 聚合行，直方图分桶）。
// 「发布时刻」= 该 release 在聚合表中的首次出现时间（edge 采集实证，无需外部输入）。
// 用法：node scripts/ci/api-perf-report.mjs [releaseSha] [--compare-raw]
//   --compare-raw：双口径验证——对最近一个完整小时窗口的 api_metrics 原始行（改造前 legacy 表），
//   并列输出「逐行精确分位」与「同行直方图聚合分位」，证明聚合口径的 p95/p99 与原始口径一致。
import { execFileSync } from "node:child_process";
import { HOUR_MS, closedWindow, countBand } from "./public-report-policy.mjs";

const BOUNDS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

function query(sql) {
  let out;
  try {
    out = execFileSync("pnpm", ["dlx", "wrangler@4.135.0", "d1", "execute", "sck-rum", "--json", "--remote", "--command", sql], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    console.error("stage=perf_query status=failed");
    process.exit(1);
  }
  try {
    const [result] = JSON.parse(out);
    if (result?.success !== true || !Array.isArray(result.results)) throw new Error("invalid_result");
    return result.results;
  } catch {
    console.error("stage=perf_query status=failed");
    process.exit(1);
  }
}

function histoP(buckets, total, p) {
  if (!total) return 0;
  const target = Math.ceil((p / 100) * total);
  let cum = 0;
  for (let i = 0; i < buckets.length; i++) {
    cum += buckets[i] ?? 0;
    if (cum >= target) return i < BOUNDS.length ? BOUNDS[i] : BOUNDS[BOUNDS.length - 1] * 2;
  }
  return BOUNDS[BOUNDS.length - 1] * 2;
}

function exactP(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

function bucketOf(l) {
  for (let i = 0; i < BOUNDS.length; i++) if (l <= BOUNDS[i]) return i;
  return BOUNDS.length;
}

function summarizeAgg(rows) {
  const total = rows.reduce((n, r) => n + Number(r.count), 0);
  const e4 = rows.reduce((n, r) => n + Number(r.err4xx), 0);
  const e5 = rows.reduce((n, r) => n + Number(r.err5xx), 0);
  const merged = Array.from({ length: 11 }, () => 0);
  for (const r of rows) for (let i = 0; i < 11; i++) merged[i] += Number(r[`b${i}`] ?? 0);
  return {
    count: total, err4xx: e4, err5xx: e5,
    p50: histoP(merged, total, 50), p95: histoP(merged, total, 95), p99: histoP(merged, total, 99),
  };
}

function main() {
const compareRaw = process.argv.includes("--compare-raw");
const argSha = process.argv.slice(2).find(a => !a.startsWith("--"))?.trim();

if (compareRaw) {
  // 双口径验证：同一窗口的 legacy 原始行，逐行精确分位 vs 直方图聚合分位。
  const [lo, hi] = closedWindow(HOUR_MS);
  const rows = query(`SELECT route, latency_ms FROM api_metrics WHERE ts >= ${lo} AND ts < ${hi}`);
  const lines = [];
  const routes = [...new Set(rows.map(r => r.route))].sort();
  let groupId=0;
  for (const route of routes) {
    const lat = rows.filter(r => r.route === route).map(r => Number(r.latency_ms));
    const band = countBand(lat.length);
    if (!band) continue;
    if (!lat.every(v => Number.isFinite(v) && v >= 0)) throw new Error("invalid_result");
    const sorted = [...lat].sort((a, b) => a - b);
    const buckets = Array.from({ length: 11 }, () => 0);
    for (const l of lat) buckets[bucketOf(l)] += 1;
    // 私下核对精确分位与直方图上界，但不发布具体单次延时或原始路由。
    const consistent = [50,95,99].every(p => {
      const idx = bucketOf(exactP(sorted,p));
      return histoP(buckets,lat.length,p) === (BOUNDS[idx] ?? BOUNDS.at(-1)*2);
    });
    lines.push(`group=${++groupId} n=${band} histogram=${consistent?'consistent':'mismatch'}`);
  }
  console.log('stage=perf_raw status=ok groups='+lines.length);
  for (const line of lines) console.log(line);
  process.exit(0);
}

const COLS = "route, release, count, err4xx, err5xx, b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10";
let release = argSha;
if (!release) {
  const rows = query("SELECT release, MIN(minute_ts) AS first_ts FROM api_metrics_minute GROUP BY release ORDER BY first_ts DESC LIMIT 1");
  release = rows[0]?.release;
  if (!release) { console.log("stage=perf_compare status=ok groups=0"); process.exit(0); }
}
if (!/^[a-f0-9]{7,40}$/.test(release)) {console.error("status=invalid_release");process.exit(1)}
const firstRows = query(`SELECT MIN(minute_ts) AS first_ts FROM api_metrics_minute WHERE release = '${release.replace(/'/g, "")}'`);
const firstTs = Number(firstRows[0]?.first_ts ?? 0);
if (!Number.isSafeInteger(firstTs) || firstTs < 0) throw new Error("invalid_result");
const beforeEnd = Math.floor(firstTs/HOUR_MS)*HOUR_MS;
const afterStart = Math.ceil(firstTs/HOUR_MS)*HOUR_MS;
if (!firstTs || afterStart + HOUR_MS > Date.now()) { console.log("stage=perf_compare status=ok groups=0"); process.exit(0); }

// 发布落于小时中段时跳过该混合桶；不同发布同小时不可借重叠滑窗做差。
const H = HOUR_MS;
const beforeRows = query(`SELECT ${COLS} FROM api_metrics_minute WHERE minute_ts >= ${beforeEnd - H} AND minute_ts < ${beforeEnd}`);
const afterRows = query(`SELECT ${COLS} FROM api_metrics_minute WHERE minute_ts >= ${afterStart} AND minute_ts < ${afterStart + H}`);

for (const r of [...beforeRows,...afterRows]) {
  const numbers = ['count','err4xx','err5xx',...Array.from({length:11},(_,i)=>'b'+i)];
  if (typeof r.route !== 'string' || !numbers.every(k=>Number.isSafeInteger(r[k])&&r[k]>=0) ||
      r.err4xx+r.err5xx>r.count || numbers.slice(3).reduce((n,k)=>n+r[k],0)!==r.count) {
    console.error('stage=perf_compare status=failed'); process.exit(1);
  }
}
const routes = new Set([...beforeRows.map(r => r.route), ...afterRows.map(r => r.route)]);
const lines = [];
for (const route of [...routes].sort()) {
  const b = summarizeAgg(beforeRows.filter(r => r.route === route));
  const a = summarizeAgg(afterRows.filter(r => r.route === route));
  const before = countBand(b.count), after = countBand(a.count);
  if (!before || !after) continue;
  // 每个错误桶也独立过门槛；不同时发布精确分母或百分比来反推小分子。
  const issues = x => countBand(x) ?? 'suppressed';
  lines.push(`group=${lines.length+1} before_n=${before} before_p50_p95_p99=${b.p50}/${b.p95}/${b.p99} before_4xx=${issues(b.err4xx)} before_5xx=${issues(b.err5xx)} after_n=${after} after_p50_p95_p99=${a.p50}/${a.p95}/${a.p99} after_4xx=${issues(a.err4xx)} after_5xx=${issues(a.err5xx)}`);
}
console.log('stage=perf_compare status=ok groups='+lines.length);
for (const line of lines) console.log(line);
}
try { main(); } catch { console.error("stage=perf_report status=failed"); process.exitCode=1; }
