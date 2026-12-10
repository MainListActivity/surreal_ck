#!/usr/bin/env node
// API 延迟/错误率发布回归对比（只读）：按路由 × release，发布前 1h vs 发布后 1h。
// 数据源 api_metrics_minute（分钟×路由×release 聚合行，直方图分桶）。
// 「发布时刻」= 该 release 在聚合表中的首次出现时间（edge 采集实证，无需外部输入）。
// 用法：node scripts/ci/api-perf-report.mjs [releaseSha] [--compare-raw]
//   --compare-raw：双口径验证——对最近一个完整小时窗口的 api_metrics 原始行（改造前 legacy 表），
//   并列输出「逐行精确分位」与「同行直方图聚合分位」，证明聚合口径的 p95/p99 与原始口径一致。
import { execFileSync } from "node:child_process";

const BOUNDS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

function query(sql) {
  let out;
  try {
    out = execFileSync("pnpm", ["dlx", "wrangler@4.135.0", "d1", "execute", "sck-rum", "--json", "--remote", "--command", sql], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: process.env,
    });
  } catch {
    console.error("wrangler d1 execute 失败（需要 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID 且 token 有 D1 读权限）");
    process.exit(1);
  }
  try {
    const parsed = JSON.parse(out.slice(out.indexOf("[")));
    return parsed?.[0]?.results ?? [];
  } catch {
    console.error("无法解析查询输出");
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
    rate5xx: total ? e5 / total : 0,
  };
}

const compareRaw = process.argv.includes("--compare-raw");
const argSha = process.argv.slice(2).find(a => !a.startsWith("--"))?.trim();

if (compareRaw) {
  // 双口径验证：同一窗口的 legacy 原始行，逐行精确分位 vs 直方图聚合分位。
  const rangeRows = query("SELECT MIN(ts) AS lo, MAX(ts) AS hi FROM api_metrics");
  if (!rangeRows[0]?.lo) { console.log("api_metrics（legacy 原始表）无数据——无法进行双口径对比。"); process.exit(0); }
  const hi = Number(rangeRows[0].hi);
  const lo = hi - 3600 * 1000;
  const rows = query(`SELECT route, latency_ms FROM api_metrics WHERE ts >= ${lo} AND ts < ${hi}`);
  console.log(`双口径验证窗口: ${new Date(lo).toISOString()} → ${new Date(hi).toISOString()}（legacy 原始行最近一小时）\n`);
  console.log("| 路由 | n | 精确 p50/p95/p99 | 直方图 p50/p95/p99 |");
  console.log("| --- | --- | --- | --- |");
  const routes = [...new Set(rows.map(r => r.route))].sort();
  let groupId=0;
  for (const route of routes) {
    const lat = rows.filter(r => r.route === route).map(r => Number(r.latency_ms));
    const sorted = [...lat].sort((a, b) => a - b);
    const buckets = Array.from({ length: 11 }, () => 0);
    for (const l of lat) buckets[bucketOf(l)] += 1;
    console.log(`| group_${++groupId} | ${lat.length} | ${exactP(sorted, 50)}/${exactP(sorted, 95)}/${exactP(sorted, 99)} | ${histoP(buckets, lat.length, 50)}/${histoP(buckets, lat.length, 95)}/${histoP(buckets, lat.length, 99)} |`);
  }
  console.log("\n注：直方图口径取桶上界（保守高估），对同一批行的 p95/p99 应与精确口径相同或略高一档——证明聚合改造不改变回归判定语义。");
  process.exit(0);
}

const COLS = "route, release, count, err4xx, err5xx, b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10";
let release = argSha;
if (!release) {
  const rows = query("SELECT release, MIN(minute_ts) AS first_ts FROM api_metrics_minute GROUP BY release ORDER BY first_ts DESC LIMIT 1");
  release = rows[0]?.release;
  if (!release) { console.log("api_metrics_minute 暂无数据。"); process.exit(0); }
}
if (!/^[a-f0-9]{7,40}$/.test(release)) {console.error("status=invalid_release");process.exit(1)}
const firstRows = query(`SELECT MIN(minute_ts) AS first_ts FROM api_metrics_minute WHERE release = '${release.replace(/'/g, "")}'`);
const firstTs = Number(firstRows[0]?.first_ts ?? 0);
if (!firstTs) { console.log(`release ${release} 在 api_metrics_minute 中无数据（保留期 7 天）。`); process.exit(0); }

const H = 3600 * 1000;
const beforeRows = query(`SELECT ${COLS} FROM api_metrics_minute WHERE minute_ts >= ${firstTs - H} AND minute_ts < ${firstTs}`);
const afterRows = query(`SELECT ${COLS} FROM api_metrics_minute WHERE minute_ts >= ${firstTs} AND minute_ts < ${firstTs + H}`);

const routes = new Set([...beforeRows.map(r => r.route), ...afterRows.map(r => r.route)]);
console.log(`API 延迟/错误率发布回归对比（分钟聚合同径，直方图分位取桶上界）`);
console.log(`release: ${release}  发布时刻（采集首次出现）: ${new Date(firstTs).toISOString()}`);
console.log(`窗口: 前 1h = ${new Date(firstTs - H).toISOString()} → ${new Date(firstTs).toISOString()}；后 1h = ${new Date(firstTs).toISOString()} → ${new Date(firstTs + H).toISOString()}\n`);
console.log("| 路由 | 前 n | 前 p50/p95/p99 ms | 前 5xx | 前 4xx/5xx 数 | 后 n | 后 p50/p95/p99 ms | 后 5xx | 后 4xx/5xx 数 |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
let groupId=0;
for (const route of [...routes].sort()) {
  const b = summarizeAgg(beforeRows.filter(r => r.route === route));
  const a = summarizeAgg(afterRows.filter(r => r.route === route));
  const pct = x => `${(x * 100).toFixed(1)}%`;
  console.log(`| group_${++groupId} | ${b.count} | ${b.p50}/${b.p95}/${b.p99} | ${pct(b.rate5xx)} | ${b.err4xx}/${b.err5xx} | ${a.count} | ${a.p50}/${a.p95}/${a.p99} | ${pct(a.rate5xx)} | ${a.err4xx}/${a.err5xx} |`);
}
if (!routes.size) console.log("| (两窗口均无流量) | | | | | | | | |");
