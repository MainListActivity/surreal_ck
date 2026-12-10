#!/usr/bin/env node
// API 发布回归告警演练（可识别、可清理）：向 api_metrics 注入合成的基线/回归行，
// 等 edge worker 15 分钟 cron 检出并走 ops_alert 告警链（release 含 drill → 标题带 [演练]），
// 验证 api_perf_alert_delivery 落行后清理全部合成行。只用于演练，不影响真实 release 判定之外的状态。
// 用法：CLOUDFLARE_API_TOKEN/ACCOUNT_ID 环境下 `node scripts/ci/api-perf-drill.mjs`
import { execFileSync } from "node:child_process";

function query(sql) {
  const out = execFileSync("pnpm", ["dlx", "wrangler@4.135.0", "d1", "execute", "sck-rum", "--json", "--remote", "--command", sql], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: process.env,
  });
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed?.[0]?.results ?? [];
}

const now = Date.now();
const drillRelease = `drillrelease${now.toString(36)}`.slice(0, 40);
const baselineRelease = `drillbaseline${now.toString(36)}`.slice(0, 40);
const route = "/api/drill/perf-check";
// 聚合同径：分钟×路由×release 一行，count/err4xx/err5xx + b0..b10 直方图。
// 100ms → b3(≤100)；800ms → b6(≤1000)。b3=8 行 / b6=8 行。
function minuteOf(ts) { return Math.floor(ts / 60000) * 60000; }
function row(minuteTs, release, count, b3, b6) {
  const buckets = [0, 0, 0, b3, 0, 0, b6, 0, 0, 0, 0];
  return `(${minuteTs}, '${route}', '${release}', ${count}, 0, 0, ${buckets.join(", ")})`;
}
// 基线：45 分钟前的分钟行（落在 [first_ts-7d, first_ts) 窗口内）；回归：2 分钟前（first_ts 在近 30 分钟内）。
const insertSql = `INSERT INTO api_metrics_minute (minute_ts, route, release, count, err4xx, err5xx, b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10) VALUES
  ${row(minuteOf(now - 45 * 60 * 1000), baselineRelease, 8, 8, 0)},
  ${row(minuteOf(now - 2 * 60 * 1000), drillRelease, 8, 0, 8)}`;
query(insertSql);
console.log(`[演练] 合成行已注入：drill release=${drillRelease} route=${route}`);
console.log(`[演练] 等待 edge cron（:00/:15/:30/:45）检出回归并告警，最长 20 分钟…`);

const fp = `api-perf:p95:${route}:${drillRelease}`;
const deadline = now + 20 * 60 * 1000;
let delivered = null;
while (Date.now() < deadline) {
  await new Promise(r => setTimeout(r, 60 * 1000));
  const rows = query(`SELECT fp, first_attempt_at, delivered_at FROM api_perf_alert_delivery WHERE fp = '${fp}'`);
  if (rows.length && rows[0].delivered_at != null) { delivered = rows[0]; break; }
  if (rows.length) console.log(`[演练] 已登记首试 first_attempt_at=${rows[0].first_attempt_at}，等待送达…`);
  else console.log(`[演练] 尚未检出（${new Date().toISOString()}）…`);
}

// 清理：合成行一律删除；delivery 行保留作演练证据（fp 含 drill 标记，不会与真实告警碰撞）。
query(`DELETE FROM api_metrics_minute WHERE release IN ('${drillRelease}', '${baselineRelease}')`);
console.log("[演练] 合成 api_metrics 行已清理");

if (!delivered) {
  console.error("[演练] 20 分钟内未观察到 delivered_at——告警链未闭环，需要排查");
  process.exit(1);
}
console.log(`[演练] 告警链闭环：fp=${delivered.fp}`);
console.log(`[演练] first_attempt_at=${new Date(Number(delivered.first_attempt_at)).toISOString()}（=告警 occurred_at）`);
console.log(`[演练] delivered_at=${new Date(Number(delivered.delivered_at)).toISOString()}`);
