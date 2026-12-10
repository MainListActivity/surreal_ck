#!/usr/bin/env node
// 账户级 KV 写入读出（只读）：当日 00:00 UTC 至今，按 namespace 拆分的写入数。
// 用于 D58 验证「拨测迁 D1 后账户 KV 写入只来自 IdP」。schema 校正在即，错误原文输出便于迭代。
// 用法：CLOUDFLARE_API_TOKEN/ACCOUNT_ID 环境下 `node scripts/ci/kv-write-report.mjs`
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !token) { console.error("需要 CLOUDFLARE_API_TOKEN/CLOUDFLARE_ACCOUNT_ID"); process.exit(1); }
const today = new Date().toISOString().slice(0, 10);
const query = `query ($tag: String!, $since: Time!, $until: Time!) {
  viewer { accounts(filter: { accountTag: $tag }) {
    kvOperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
      count
      dimensions { actionType namespaceId }
    }
  } }
}`;
const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ query, variables: { tag: account, since: `${today}T00:00:00Z`, until: new Date().toISOString() } }),
});
const payload = await res.json();
if (payload.errors?.length) {
  console.log("graphql errors（原文，schema 迭代依据）:");
  console.log(JSON.stringify(payload.errors, null, 2).slice(0, 2000));
  process.exit(1);
}
const groups = payload.data?.viewer?.accounts?.[0]?.kvOperationsAdaptiveGroups ?? [];
let total = 0;
const byNs = {};
for (const g of groups) {
  if (g.dimensions?.actionType !== "write") continue;
  const n = g.count ?? 0;
  total += n;
  byNs[g.dimensions?.namespaceId ?? "unknown"] = (byNs[g.dimensions?.namespaceId ?? "unknown"] ?? 0) + n;
}
console.log(`当日（${today} UTC 起）账户 KV 写入总计: ${total}`);
console.log("按 namespace 拆分:");
for (const [ns, n] of Object.entries(byNs).sort((a, b) => b[1] - a[1])) console.log(`  ${ns}: ${n}`);
if (!Object.keys(byNs).length) console.log("  (无写入)");
