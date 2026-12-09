// RUM 数据只读查询入口：输出按 页面×设备 的 p75 表。
// 用法：CF_ACCOUNT_ID=... CF_API_TOKEN=... node scripts/rum-report.mjs [--hours 24]
// 凭证不存仓库——本地运行时从环境变量读；生产执行路径是 .github/workflows/rum-report.yml
// （复用 CI 已有 CLOUDFLARE_* secrets，不经任何人手抄）。
const args = process.argv.slice(2);
const hoursIdx = args.indexOf("--hours");
const hours = hoursIdx >= 0 ? Number(args[hoursIdx + 1]) : 24;

const accountId = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
if (!accountId || !apiToken) {
  console.error("需要 CF_ACCOUNT_ID 与 CF_API_TOKEN 环境变量（不存仓库）");
  process.exit(2);
}

const query = `
  SELECT
    blob2 AS path,
    blob4 AS device,
    blob1 AS metric,
    count() AS samples,
    quantile(0.75)(double1) AS p75,
    quantile(0.5)(double1) AS p50
  FROM sck_rum
  WHERE timestamp > NOW() - INTERVAL '${Math.max(1, Math.min(720, hours))}' HOUR
  GROUP BY path, device, metric
  ORDER BY path, device, metric
  FORMAT JSON
`;

const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`, {
  method: "POST",
  headers: { authorization: `Bearer ${apiToken}`, "content-type": "text/plain" },
  body: query,
});
if (!res.ok) {
  console.error(`查询失败: ${res.status} ${await res.text()}`);
  process.exit(1);
}
const rows = await res.json();

// rows: newline-delimited JSON objects（AE SQL FORMAT JSON）
const parsed = (typeof rows === "string" ? rows : JSON.stringify(rows))
  .split("\n")
  .filter((line) => line.trim().startsWith("{"))
  .map((line) => JSON.parse(line));

if (!parsed.length) {
  console.log(`最近 ${hours}h 无样本（新上线或采样率/流量低——如实说明即可）`);
  process.exit(0);
}

const key = (r) => `${r.path} ${r.device}`;
const pages = [...new Set(parsed.map(key))];
const metrics = ["LCP", "INP", "CLS", "FCP", "TTFB"];
console.log(`RUM p75（最近 ${hours}h，样本量 n）\n`);
console.log(["page/device".padEnd(28), ...metrics.map((m) => m.padStart(10))].join(""));
for (const page of pages.sort()) {
  const cells = metrics.map((m) => {
    const row = parsed.find((r) => key(r) === page && r.metric === m);
    if (!row) return "-".padStart(10);
    const unit = m === "CLS" ? row.p75.toFixed(3) : Math.round(row.p75) + "ms";
    return `${unit}/${row.samples}`.padStart(10);
  });
  console.log([page.padEnd(28), ...cells].join(""));
}
