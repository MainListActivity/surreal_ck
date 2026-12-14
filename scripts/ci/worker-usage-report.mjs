#!/usr/bin/env node
// Cloudflare Workers 按小时/脚本请求量只读报告。用于空闲基线改造前后对比；
// 输出 requests（计费入站请求），subrequests 仅辅助定位拨测放大，不计入免费档请求数。
import { pathToFileURL } from "node:url";

const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

function count(value) {
  return Math.round(typeof value === "number" && Number.isFinite(value) ? value : 0);
}

export function summarizeRows(rows) {
  const scripts = new Map();
  const hours = new Map();
  let total = 0;
  for (const row of rows) {
    const script = row?.dimensions?.scriptName || "(unknown)";
    const hour = row?.dimensions?.datetimeHour || "(unknown)";
    const requests = count(row?.sum?.requests);
    const subrequests = count(row?.sum?.subrequests);
    const errors = count(row?.sum?.errors);
    total += requests;
    const scriptRow = scripts.get(script) ?? { requests: 0, subrequests: 0, errors: 0, maxHour: 0 };
    scriptRow.requests += requests;
    scriptRow.subrequests += subrequests;
    scriptRow.errors += errors;
    scriptRow.maxHour = Math.max(scriptRow.maxHour, requests);
    scripts.set(script, scriptRow);
    const hourRow = hours.get(hour) ?? { total: 0, scripts: new Map() };
    hourRow.total += requests;
    hourRow.scripts.set(script, (hourRow.scripts.get(script) ?? 0) + requests);
    hours.set(hour, hourRow);
  }
  return { total, scripts, hours };
}

export function formatReport(rows, since, until) {
  const summary = summarizeRows(rows);
  const lines = [
    `window=${since}/${until}`,
    `total_requests=${summary.total}`,
    "script_totals:",
  ];
  for (const [script, row] of [...summary.scripts].sort((a, b) => b[1].requests - a[1].requests)) {
    lines.push(`  ${script}: requests=${row.requests} max_hour=${row.maxHour} errors=${row.errors} subrequests=${row.subrequests}`);
  }
  lines.push("hourly:");
  for (const [hour, row] of [...summary.hours].sort(([a], [b]) => a.localeCompare(b))) {
    const parts = [...row.scripts].sort((a, b) => b[1] - a[1]).map(([script, n]) => `${script}=${n}`).join(" ");
    lines.push(`  ${hour} total=${row.total}${parts ? ` ${parts}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) {
    console.error("需要 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID");
    process.exit(1);
  }
  const hours = 48;
  const end = new Date();
  end.setUTCMinutes(0, 0, 0);
  const start = new Date(end.getTime() - hours * 3600_000);
  const since = start.toISOString().replace(".000Z", "Z");
  const until = end.toISOString().replace(".000Z", "Z");
  const query = `query ($tag: String!, $since: Time!, $until: Time!) {
    viewer {
      accounts(filter: { accountTag: $tag }) {
        workersInvocationsAdaptive(
          limit: 10000
          filter: { datetime_geq: $since, datetime_lt: $until }
        ) {
          dimensions { scriptName datetimeHour }
          sum { requests subrequests errors }
        }
      }
    }
  }`;
  const response = await fetch(GRAPHQL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables: { tag: account, since, until } }),
  });
  const payload = await response.json();
  if (payload.errors?.length) {
    console.error(JSON.stringify(payload.errors, null, 2));
    process.exit(1);
  }
  const rows = payload.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (!Array.isArray(rows)) {
    console.error("workersInvocationsAdaptive 响应为空");
    process.exit(1);
  }
  process.stdout.write(formatReport(rows, since, until));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
