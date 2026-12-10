// RUM 数据只读查询入口：输出按 页面×设备 的 p75 表（D1 存储版）。
// 用法：CF_ACCOUNT_ID=... CF_API_TOKEN=... node scripts/rum-report.mjs [--hours 24]
// 凭证不存仓库——本地运行时从环境变量读；生产执行路径是 .github/workflows/rum-report.yml
// （复用 CI 已有 CLOUDFLARE_* secrets，不经任何人手抄）。
const args = process.argv.slice(2);
const hoursIdx = args.indexOf("--hours");
const hours = hoursIdx >= 0 ? Number(args[hoursIdx + 1]) : 24;

if (!Number.isSafeInteger(hours) || hours < 1 || hours > 720) {console.error("status=invalid_input");process.exit(2)}
const accountId = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
if (!accountId || !apiToken) {
  console.error("需要 CF_ACCOUNT_ID 与 CF_API_TOKEN 环境变量（不存仓库）");
  process.exit(2);
}

const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
const headers = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

async function cf(path, options = {}) {
  const res = await fetch(`${api}${path}`, { headers, ...options });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.success === false) {
    const msg = body?.errors?.map((e) => e.message).join("; ") || res.status;
    throw new Error(`CF API ${path}: ${msg}`);
  }
  return body?.result;
}

// 按名称发现数据库（uuid 不入库不入仓，运行时解析）
const dbs = await cf(`/d1/database?per_page=100`);
const db = (dbs || []).find((d) => d.name === "sck-rum");
if (!db) {
  console.error("未找到 D1 数据库 sck-rum——RUM 存储未上线或 token 无权限");
  process.exit(1);
}

const sinceMs = Date.now() - Math.max(1, Math.min(720, hours)) * 3600 * 1000;
// 只拉聚合需要的列；p75/p50 在客户端计算（D1 无原生 quantile）
const result = await cf(`/d1/database/${db.uuid}/query`, {
  method: "POST",
  body: JSON.stringify({
    sql: "SELECT metric, path, device, value FROM rum_vital WHERE ts > ?1 AND syn = 0",
    params: [sinceMs],
  }),
});
const rows = result?.[0]?.results;
if (result?.[0]?.success !== true || !Array.isArray(rows) || !rows.every(r =>
    typeof r.path === "string" && typeof r.device === "string" &&
    ["LCP","INP","CLS","FCP","TTFB"].includes(r.metric) &&
    typeof r.value === "number" && Number.isFinite(r.value) && r.value >= 0)) {
  console.error("status=invalid_result"); process.exit(1);
}

if (!rows.length) {
  console.log(`最近 ${hours}h 无样本（新上线或采样率/流量低——如实说明即可）`);
  process.exit(0);
}

function quantile(sorted, q) {
  if (!sorted.length) return undefined;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1];
  return next === undefined ? sorted[base] : sorted[base] + rest * (next - sorted[base]);
}

// 聚合：page×device×metric -> sorted values
const groups = new Map();
for (const row of rows) {
  const key = `${row.path} ${row.device} ${row.metric}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(Number(row.value));
}
for (const values of groups.values()) values.sort((a, b) => a - b);

const metrics = ["LCP", "INP", "CLS", "FCP", "TTFB"];
const pageKeys = [...new Set(rows.map((r) => `${r.path} ${r.device}`))].sort();
const get = (page, metric) => groups.get(`${page} ${metric}`);

console.log(`RUM p75（最近 ${hours}h，格式：p75/n）\n`);
console.log(["page/device".padEnd(30), ...metrics.map((m) => m.padStart(14))].join(""));
let groupId=0;
for (const page of pageKeys) {
  const cells = metrics.map((m) => {
    const values = get(page, m);
    if (!values?.length) return "-".padStart(14);
    const p75 = quantile(values, 0.75);
    const text = `${m === "CLS" ? p75.toFixed(3) : Math.round(p75)}/${values.length}`;
    return text.padStart(14);
  });
  console.log(("group_" + (++groupId)).padEnd(30) + cells.join(""));
}
console.log(`\n总样本行数（按 metric 展开）: ${rows.length}`);
