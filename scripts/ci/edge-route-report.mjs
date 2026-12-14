#!/usr/bin/env node
// edge Worker 代理 API 的路由×小时只读报告。数据源是 edge 已写入 RUM D1 的
// api_metrics_minute（只含 Hono 路由模板/分钟聚合，不含 query、用户、IP）；用于空闲基线归因，
// 不请求生产应用本身。
import { pathToFileURL } from "node:url";

const API_BASE = "https://api.cloudflare.com/client/v4";

function count(value) {
  return Math.round(typeof value === "number" && Number.isFinite(value) ? value : 0);
}

export function summarizeRows(rows) {
  const routes = new Map();
  const hours = new Map();
  let total = 0;
  for (const row of rows) {
    const route = row?.route || "(unknown)";
    const hourTs = count(row?.hour_ts);
    const hour = Number.isFinite(hourTs) && hourTs > 0 ? new Date(hourTs).toISOString().replace(".000Z", "Z") : "(unknown)";
    const n = count(row?.requests);
    const err4xx = count(row?.err4xx);
    const err5xx = count(row?.err5xx);
    total += n;
    const routeRow = routes.get(route) ?? { requests: 0, err4xx: 0, err5xx: 0, maxHour: 0 };
    routeRow.requests += n;
    routeRow.err4xx += err4xx;
    routeRow.err5xx += err5xx;
    routeRow.maxHour = Math.max(routeRow.maxHour, n);
    routes.set(route, routeRow);
    const hourRow = hours.get(hour) ?? { total: 0, routes: new Map() };
    hourRow.total += n;
    hourRow.routes.set(route, (hourRow.routes.get(route) ?? 0) + n);
    hours.set(hour, hourRow);
  }
  return { total, routes, hours };
}

export function formatReport(rows, since, until) {
  const summary = summarizeRows(rows);
  const lines = [
    `window=${since}/${until}`,
    `total_proxy_requests=${summary.total}`,
    "route_totals:",
  ];
  for (const [route, row] of [...summary.routes].sort((a, b) => b[1].requests - a[1].requests)) {
    lines.push(`  ${route}: requests=${row.requests} max_hour=${row.maxHour} err4xx=${row.err4xx} err5xx=${row.err5xx}`);
  }
  lines.push("hourly:");
  for (const [hour, row] of [...summary.hours].sort(([a], [b]) => a.localeCompare(b))) {
    const parts = [...row.routes].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([route, n]) => `${route}=${n}`).join(" ");
    lines.push(`  ${hour} total=${row.total}${parts ? ` ${parts}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

async function cloudflareJson(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(options.headers ?? {}) },
  });
  const payload = await response.json();
  if (!response.ok || payload.success === false || payload.errors?.length) {
    throw new Error(`Cloudflare API ${response.status}: ${JSON.stringify(payload.errors ?? payload).slice(0, 500)}`);
  }
  return payload;
}

async function main() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) {
    console.error("需要 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID");
    process.exit(1);
  }
  const databases = await cloudflareJson(`${API_BASE}/accounts/${account}/d1/database?per_page=100`, token);
  const database = databases.result?.find((row) => row.name === "sck-rum");
  if (!database?.uuid) throw new Error("找不到 D1 数据库 sck-rum");
  const hours = 48;
  const end = new Date();
  end.setUTCMinutes(0, 0, 0);
  const start = new Date(end.getTime() - hours * 3600_000);
  const since = start.toISOString().replace(".000Z", "Z");
  const until = end.toISOString().replace(".000Z", "Z");
  const payload = await cloudflareJson(`${API_BASE}/accounts/${account}/d1/database/${database.uuid}/query`, token, {
    method: "POST",
    body: JSON.stringify({
      sql: `SELECT minute_ts - (minute_ts % 3600000) AS hour_ts, route,
              SUM(count) AS requests, SUM(err4xx) AS err4xx, SUM(err5xx) AS err5xx
            FROM api_metrics_minute
            WHERE minute_ts >= ${start.getTime()} AND minute_ts < ${end.getTime()}
            GROUP BY hour_ts, route
            ORDER BY hour_ts ASC, requests DESC`,
    }),
  });
  const rows = payload.result?.[0]?.results;
  if (!Array.isArray(rows)) throw new Error("D1 api_metrics_minute 响应为空");
  process.stdout.write(formatReport(rows, since, until));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
