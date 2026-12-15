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

// D1 写入：多候选 schema 探测——一次运行收集所有候选的结果/错误，加速迭代。
async function gql(query, variables) {
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}
const since = `${today}T00:00:00Z`;
const until = new Date().toISOString();
const vars = { tag: account, since, until };
const candidates = [
  ["sum.writeQueries/rowsWritten", `query ($tag: String!, $since: Time!, $until: Time!) {
    viewer { accounts(filter: { accountTag: $tag }) {
      d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
        dimensions { databaseId }
        sum { writeQueries rowsWritten }
      } } } }`],
  ["count-only", `query ($tag: String!, $since: Time!, $until: Time!) {
    viewer { accounts(filter: { accountTag: $tag }) {
      d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
        count
        dimensions { databaseId actionType }
      } } } }`],
  ["introspect-sum-type", `{ __type(name: "D1AnalyticsAdaptiveGroupsSum") { fields { name } } }`],
  ["introspect-dims-type", `{ __type(name: "D1AnalyticsAdaptiveGroupsDimensions") { fields { name } } }`],
];
console.log("\nD1 写入（多候选 schema 探测）:");
for (const [label, q] of candidates) {
  try {
    const payload = await gql(q, vars);
    if (payload.errors?.length) {
      console.log(`  [${label}] error: ${payload.errors[0]?.message?.slice(0, 200)}`);
    } else {
      console.log(`  [${label}] ok: ${JSON.stringify(payload.data).slice(0, 600)}`);
    }
  } catch (e) {
    console.log(`  [${label}] fetch error: ${String(e).slice(0, 120)}`);
  }
}

// 运营就绪只读扩展：上一完整 UTC 日 D1/KV 日额度，以及本月 R2 免费包含量对照。
// schema 迭代仍以原文错误输出；成功行可直接进入审计报告。
const dayMs = 24 * 3600 * 1000;
const nowDate = new Date();
const utcTodayStart = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()));
const yesterdayStart = new Date(utcTodayStart.getTime() - dayMs);
const prevSince = yesterdayStart.toISOString();
const prevUntil = utcTodayStart.toISOString();
const monthStart = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1)).toISOString();
const fullVars = { tag: account, since: prevSince, until: prevUntil };
console.log(`\n上一完整 UTC 日窗口: ${prevSince}/${prevUntil}`);

const d1DailyQuery = `query ($tag: String!, $since: Time!, $until: Time!) {
  viewer { accounts(filter: { accountTag: $tag }) {
    d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
      dimensions { databaseId }
      sum { readQueries rowsRead writeQueries rowsWritten }
    }
  } }
}`;
{
  const payload = await gql(d1DailyQuery, fullVars);
  if (payload.errors?.length) console.log(`D1 日用量 error: ${payload.errors[0]?.message?.slice(0, 300)}`);
  else {
    const rows = payload.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
    const total = rows.reduce((a, r) => ({
      readQueries: a.readQueries + (r.sum?.readQueries ?? 0), rowsRead: a.rowsRead + (r.sum?.rowsRead ?? 0),
      writeQueries: a.writeQueries + (r.sum?.writeQueries ?? 0), rowsWritten: a.rowsWritten + (r.sum?.rowsWritten ?? 0)
    }), { readQueries: 0, rowsRead: 0, writeQueries: 0, rowsWritten: 0 });
    console.log(`D1 日用量: readQueries=${total.readQueries} rowsRead=${total.rowsRead}/5000000 writeQueries=${total.writeQueries} rowsWritten=${total.rowsWritten}/100000`);
    for (const r of rows) console.log(`  d1 ${r.dimensions?.databaseId}: readQueries=${r.sum?.readQueries ?? 0} rowsRead=${r.sum?.rowsRead ?? 0} writeQueries=${r.sum?.writeQueries ?? 0} rowsWritten=${r.sum?.rowsWritten ?? 0}`);
  }
}

const kvDailyQuery = `query ($tag: String!, $since: Time!, $until: Time!) {
  viewer { accounts(filter: { accountTag: $tag }) {
    kvOperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
      count
      dimensions { actionType namespaceId }
    }
  } }
}`;
{
  const payload = await gql(kvDailyQuery, fullVars);
  if (payload.errors?.length) console.log(`KV 日用量 error: ${payload.errors[0]?.message?.slice(0, 300)}`);
  else {
    const rows = payload.data?.viewer?.accounts?.[0]?.kvOperationsAdaptiveGroups ?? [];
    const totals = {};
    for (const r of rows) {
      const action = r.dimensions?.actionType ?? "unknown";
      totals[action] = (totals[action] ?? 0) + (r.count ?? 0);
    }
    console.log(`KV 日用量: reads=${totals.read ?? 0}/100000 writes=${totals.write ?? 0}/1000 deletes=${totals.delete ?? 0}/1000 lists=${totals.list ?? 0}/1000`);
  }
}

const r2OpsQuery = `query ($tag: String!, $since: Time!, $until: Time!) {
  viewer { accounts(filter: { accountTag: $tag }) {
    r2OperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
      dimensions { actionType bucketName }
      sum { requests }
    }
  } }
}`;
const classA = new Set(["PutObject", "CreateMultipartUpload", "UploadPart", "CompleteMultipartUpload", "UploadPartCopy", "CopyObject", "DeleteObject", "DeleteObjects", "AbortMultipartUpload", "ListBuckets", "CreateBucket", "DeleteBucket", "PutBucketEncryption", "PutBucketCors", "PutBucketLifecycle", "PutBucketPolicy", "PutBucketObjectLockConfiguration", "PutBucketReplicationConfiguration", "PutBucketVersioning", "PutObjectRetention", "PutObjectLegalHold", "ListMultipartUploads", "ListParts"]);
const classB = new Set(["GetObject", "HeadObject", "ListObjects", "ListObjectsV2", "GetBucketEncryption", "GetBucketCors", "GetBucketLifecycle", "GetBucketPolicy", "GetBucketObjectLockConfiguration", "GetBucketReplicationConfiguration", "GetBucketVersioning", "GetObjectRetention", "GetObjectLegalHold", "HeadBucket"]);
{
  const payload = await gql(r2OpsQuery, { tag: account, since: monthStart, until: nowDate.toISOString() });
  if (payload.errors?.length) console.log(`R2 月操作 error: ${payload.errors[0]?.message?.slice(0, 300)}`);
  else {
    const rows = payload.data?.viewer?.accounts?.[0]?.r2OperationsAdaptiveGroups ?? [];
    let a = 0, b = 0, other = 0;
    for (const r of rows) {
      const n = r.sum?.requests ?? 0, action = r.dimensions?.actionType ?? "";
      if (classA.has(action)) a += n; else if (classB.has(action)) b += n; else other += n;
    }
    console.log(`R2 本月操作: classA=${a}/1000000 classB=${b}/10000000 other=${other}`);
  }
}
const r2StorageQuery = `query ($tag: String!, $since: Time!, $until: Time!) {
  viewer { accounts(filter: { accountTag: $tag }) {
    r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
      dimensions { bucketName }
      max { payloadSize metadataSize objectCount }
    }
  } }
}`;
{
  const payload = await gql(r2StorageQuery, { tag: account, since: monthStart, until: nowDate.toISOString() });
  if (payload.errors?.length) console.log(`R2 存储 error: ${payload.errors[0]?.message?.slice(0, 300)}`);
  else {
    const rows = payload.data?.viewer?.accounts?.[0]?.r2StorageAdaptiveGroups ?? [];
    let bytes = 0, objects = 0;
    for (const r of rows) {
      bytes += (r.max?.payloadSize ?? 0) + (r.max?.metadataSize ?? 0);
      objects += r.max?.objectCount ?? 0;
    }
    console.log(`R2 当前存储: bytes=${bytes}/10737418240 objects=${objects}`);
    for (const r of rows) console.log(`  r2 ${r.dimensions?.bucketName}: bytes=${(r.max?.payloadSize ?? 0) + (r.max?.metadataSize ?? 0)} objects=${r.max?.objectCount ?? 0}`);
  }
}
