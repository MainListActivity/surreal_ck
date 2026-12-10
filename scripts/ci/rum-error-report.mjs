#!/usr/bin/env node
// 浏览器错误只读报告：过去 24h 按指纹 Top N、首次/最近出现、release sha、页面模板。
// 用法：CLOUDFLARE_API_TOKEN/ACCOUNT_ID 环境下 `node scripts/ci/rum-error-report.mjs [topN]`
// 凭证不进仓库、不进输出；查询只读。
import { execFileSync } from "node:child_process";

const topN = Number(process.argv[2] ?? 20);
const since = Date.now() - 24 * 3600 * 1000;
const sql = `SELECT fp, kind, msg, COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts,
  GROUP_CONCAT(DISTINCT release) AS releases, GROUP_CONCAT(DISTINCT path) AS paths
  FROM rum_error WHERE ts > ${since} AND syn = 0 GROUP BY fp ORDER BY n DESC LIMIT ${topN}`;

let out;
try {
  out = execFileSync("pnpm", ["dlx", "wrangler@4.135.0", "d1", "execute", "sck-rum", "--json", "--remote", "--command", sql], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: process.env,
  });
} catch (err) {
  console.error("wrangler d1 execute 失败（需要 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID 且 token 有 D1 读权限）");
  // 底层原因必须原文可见：token 失效、D1 API 抖动、schema 漂移的诊断路径完全不同。
  const detail = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join("\n").trim();
  if (detail) console.error(detail.slice(0, 4000));
  process.exit(1);
}
let rows = [];
try {
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  rows = parsed?.[0]?.results ?? [];
} catch {
  console.error("无法解析查询输出");
  process.exit(1);
}
if (rows.length === 0) {
  console.log("过去 24h 无错误事件。");
  process.exit(0);
}
console.log(`过去 24h 浏览器错误 Top ${topN}（按指纹聚合）：\n`);
for (const row of rows) {
  console.log(`[${row.n}×] fp=${row.fp} kind=${row.kind}`);
  console.log(`  msg: ${row.msg}`);
  console.log(`  首次: ${new Date(row.first_ts).toISOString()}  最近: ${new Date(row.last_ts).toISOString()}`);
  console.log(`  release: ${row.releases ?? "(未知)"}  页面: ${row.paths}`);
  console.log();
}
