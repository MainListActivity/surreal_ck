// 只读 RUM p75。公开报表限最近一个完整 UTC 日：同一天重跑不产生重叠滑窗。
// 仅在数据库内收敛历史原始路径，输出从不含路径、资源标识、原始行、总样本或小组占位。
import { readFileSync } from 'node:fs';
import { MIN_PUBLIC_SAMPLES, DAY_MS, closedWindow, countBand } from './ci/public-report-policy.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--hours' || args[1] !== '24')) {
  console.error('status=invalid_input'); process.exit(2);
}
const account = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
const metrics = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'];
const devices = ['mobile', 'desktop'];
async function cf(path, opts = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...opts,
  });
  const body = await res.json();
  if (!res.ok || body?.success !== true) throw new Error('query_failed');
  return body.result;
}
try {
  if (!account || !token) throw new Error('unconfigured');
  const templates = Object.keys(JSON.parse(readFileSync(new URL('../shared/src/rum-route-templates.json', import.meta.url), 'utf8'))).sort();
  const db = (await cf('/d1/database?per_page=100')).find((d) => d.name === 'sck-rum');
  if (!db || typeof db.uuid !== 'string') throw new Error('unconfigured');
  const [start, end] = closedWindow(DAY_MS);
  // 保持原 p75 线性插值；在 SQL 内完成分组与选秩，不读回逐事件行。
  const sql = `WITH normalized AS (
    SELECT CASE WHEN path IN (SELECT value FROM json_each(?3)) THEN path ELSE '/*other' END AS route,
           metric, device, value
    FROM rum_vital WHERE ts >= ?1 AND ts < ?2 AND syn = 0
      AND metric IN ('LCP','INP','CLS','FCP','TTFB') AND device IN ('mobile','desktop')
      AND typeof(value) IN ('integer','real') AND value BETWEEN 0 AND 600000
  ), ranked AS (
    SELECT route, metric, device, value, ROW_NUMBER() OVER (PARTITION BY route,metric,device ORDER BY value) AS pos,
           COUNT(*) OVER (PARTITION BY route,metric,device) AS n FROM normalized
  ), endpoints AS (
    SELECT route, metric, device, n,
           MAX(CASE WHEN pos = (3*(n-1))/4+1 THEN value END) AS lo,
           MAX(CASE WHEN pos = (3*(n-1))/4+2 THEN value END) AS hi
    FROM ranked WHERE n >= ${MIN_PUBLIC_SAMPLES} AND pos IN ((3*(n-1))/4+1, (3*(n-1))/4+2)
    GROUP BY route,metric,device,n
  ) SELECT route, metric, device, n,
           lo + (hi-lo) * ((3*(n-1)) % 4) / 4.0 AS p75
    FROM endpoints ORDER BY route,device,metric`;
  const [result] = await cf(`/d1/database/${encodeURIComponent(db.uuid)}/query`, {
    method: 'POST', body: JSON.stringify({ sql, params: [start, end, JSON.stringify(templates)] }),
  });
  if (result?.success !== true || !Array.isArray(result.results) ||
      result.results.length > templates.length * metrics.length * devices.length) throw new Error('query_failed');
  // 全量投影校验后再输出；拒绝未知类别，不透传响应的任何其它字段。
  const lines = [];
  const seen = new Set();
  for (const { route, metric, device, n, p75 } of result.results) {
    const index = templates.indexOf(route);
    if (index < 0 || !metrics.includes(metric) || !devices.includes(device) ||
        typeof p75 !== 'number' || !Number.isFinite(p75) || p75 < 0 || p75 > 600000) throw new Error('invalid_result');
    const id = `${index}/${device}/${metric}`;
    if (seen.has(id)) throw new Error('invalid_result');
    seen.add(id);
    const band = countBand(n);
    if (band !== null) lines.push(`group=${index+1} device=${device} metric=${metric} n=${band} p75=${metric==='CLS'?p75.toFixed(3):Math.round(p75)}`);
  }
  console.log('stage=rum_vitals status=ok groups='+lines.length);
  for (const line of lines) console.log(line);
} catch {
  console.error('stage=rum_vitals status=failed'); process.exitCode = 1;
}
