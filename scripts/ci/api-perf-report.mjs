#!/usr/bin/env node
// API 延迟/错误率发布回归对比（只读）：按路由 × release，发布前 1h vs 发布后 1h。
// 「发布时刻」= 该 release 在 api_metrics 中的首次出现时间（edge 采集实证，无需外部输入）。
// 用法：CLOUDFLARE_API_TOKEN/ACCOUNT_ID 环境下 `node scripts/ci/api-perf-report.mjs [releaseSha]`
// 缺省 sha 时取最新 release。凭证不进仓库、不进输出；查询只读。
import { execFileSync } from "node:child_process";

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

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

function summarize(rows) {
  const lat = rows.map(r => r.latency_ms).sort((a, b) => a - b);
  const statuses = {};
  for (const r of rows) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  const fives = rows.filter(r => r.status >= 500 && r.status < 600).length;
  return {
    count: rows.length,
    p50: percentile(lat, 50), p95: percentile(lat, 95), p99: percentile(lat, 99),
    rate5xx: rows.length ? fives / rows.length : 0,
    statuses: Object.entries(statuses).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(" "),
  };
}

const argSha = process.argv[2]?.trim();
let release = argSha;
if (!release) {
  const rows = query("SELECT release, MIN(ts) AS first_ts FROM api_metrics GROUP BY release ORDER BY first_ts DESC LIMIT 1");
  release = rows[0]?.release;
  if (!release) { console.log("api_metrics 暂无数据。"); process.exit(0); }
}
const firstRows = query(`SELECT MIN(ts) AS first_ts FROM api_metrics WHERE release = '${release.replace(/'/g, "")}'`);
const firstTs = Number(firstRows[0]?.first_ts ?? 0);
if (!firstTs) { console.log(`release ${release} 在 api_metrics 中无数据（保留期 7 天）。`); process.exit(0); }

const H = 3600 * 1000;
const beforeRows = query(`SELECT route, status, latency_ms FROM api_metrics WHERE ts >= ${firstTs - H} AND ts < ${firstTs}`);
const afterRows = query(`SELECT route, status, latency_ms FROM api_metrics WHERE ts >= ${firstTs} AND ts < ${firstTs + H}`);

const routes = new Set([...beforeRows.map(r => r.route), ...afterRows.map(r => r.route)]);
console.log(`API 延迟/错误率发布回归对比`);
console.log(`release: ${release}  发布时刻（采集首次出现）: ${new Date(firstTs).toISOString()}`);
console.log(`窗口: 前 1h = ${new Date(firstTs - H).toISOString()} → ${new Date(firstTs).toISOString()}；后 1h = ${new Date(firstTs).toISOString()} → ${new Date(firstTs + H).toISOString()}\n`);
console.log("| 路由 | 前 n | 前 p50/p95/p99 ms | 前 5xx | 前状态分布 | 后 n | 后 p50/p95/p99 ms | 后 5xx | 后状态分布 |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const route of [...routes].sort()) {
  const b = summarize(beforeRows.filter(r => r.route === route));
  const a = summarize(afterRows.filter(r => r.route === route));
  const pct = x => `${(x * 100).toFixed(1)}%`;
  console.log(`| ${route} | ${b.count} | ${b.p50}/${b.p95}/${b.p99} | ${pct(b.rate5xx)} | ${b.statuses || "-"} | ${a.count} | ${a.p50}/${a.p95}/${a.p99} | ${pct(a.rate5xx)} | ${a.statuses || "-"} |`);
}
if (!routes.size) console.log("| (两窗口均无流量) | | | | | | | | |");
