import { expect, mock, test } from "bun:test";
import { loadEnv } from "../env";
import {
  OPS_ALERT_REPORT_QUERY,
  OPS_ALERT_SIGNATURE_HEADER,
  createCompanyOpsAlertSender,
  createOpsAlertSendersFromEnv,
  createOpsAlerter,
  createWebhookOpsAlertSender,
  sanitizeOpsAlert,
  signOpsAlertBody,
  type OpsAlertSender,
} from "./ops-alert";

const alert = { key: "fixture:key", severity: "critical", title: "fixture 告警", detail: { count: 6 } } as const;
const occurredAt = new Date("2026-12-05T00:00:00Z");

function recordingSender() {
  const send = mock(async () => {});
  return { sender: { name: "fixture", send } satisfies OpsAlertSender, send };
}

test("签名格式与主机脚本共用的固定向量一致", () => {
  expect(signOpsAlertBody("fixture-ops-alert-secret", 1796428800, '{"key":"fixture"}'))
    .toBe("t=1796428800,v1=afcd8171748f1e3aee7cb92c3fcc3cbe65e89192809e17ed7c46575335667689");
});

test("webhook 适配器 POST JSON，配置密钥时附签名头", async () => {
  const fetcher = mock(async (_url: URL, _init: RequestInit) => new Response(null, { status: 204 }));
  const sender = createWebhookOpsAlertSender({ url: "https://alerts.example/hook", secret: "fixture-ops-alert-secret", fetcher });
  await sender.send(alert, occurredAt);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url.href).toBe("https://alerts.example/hook");
  expect(init.method).toBe("POST");
  expect(init.redirect).toBe("error");
  const headers = new Headers(init.headers);
  expect(headers.get("Content-Type")).toBe("application/json");
  const body = String(init.body);
  expect(JSON.parse(body)).toEqual({
    key: "fixture:key", severity: "critical", title: "fixture 告警", detail: { count: 6 },
    source: "surreal-ck-server", occurred_at: "2026-12-05T00:00:00.000Z",
  });
  expect(headers.get(OPS_ALERT_SIGNATURE_HEADER))
    .toBe(signOpsAlertBody("fixture-ops-alert-secret", occurredAt.getTime() / 1_000, body));

  const unsigned = mock(async (_url: URL, _init: RequestInit) => new Response(null, { status: 200 }));
  await createWebhookOpsAlertSender({ url: "https://alerts.example/hook", fetcher: unsigned }).send(alert, occurredAt);
  expect(new Headers(unsigned.mock.calls[0]![1].headers).has(OPS_ALERT_SIGNATURE_HEADER)).toBe(false);
});

test("同 key 在窗口内只外发一次，不同 key 互不影响，窗口过后恢复", async () => {
  let now = 0;
  const { sender, send } = recordingSender();
  const sendAlert = createOpsAlerter({ senders: [sender], dedupeMs: 30 * 60_000, now: () => now });
  await sendAlert(alert);
  now += 29 * 60_000;
  await sendAlert(alert);
  await sendAlert({ ...alert, key: "fixture:other" });
  expect(send.mock.calls.map(([sent]) => sent.key)).toEqual(["fixture:key", "fixture:other"]);
  now += 60_000;
  await sendAlert(alert);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]![1]).toEqual(new Date(now));
});

test("未配置或空串时 no-op，不发请求", async () => {
  expect(createOpsAlertSendersFromEnv({})).toEqual([]);
  const fetchSpy = mock(globalThis.fetch);
  const original = globalThis.fetch;
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  try {
    const logError = mock(() => {});
    await createOpsAlerter({ senders: createOpsAlertSendersFromEnv({}), dedupeMs: 1, logError })(alert);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = original;
  }
});

test("仅公司出口的告警即使配置了通用 webhook 也只走公司系统", () => {
  const webhook = { OPS_ALERT_WEBHOOK_URL: "https://alerts.example/hook" };
  expect(createOpsAlertSendersFromEnv(webhook, { companyOnly: true })).toEqual([]);
  const config = {
    ...webhook, OPS_ALERT_COMPANY_URL: "https://company.example", OPS_ALERT_COMPANY_KEY: "fixture-company-key",
  };
  expect(createOpsAlertSendersFromEnv(config, { companyOnly: true }).map(sender => sender.name)).toEqual(["company"]);
  expect(createOpsAlertSendersFromEnv(config).map(sender => sender.name)).toEqual(["company", "webhook"]);
});

test("发送失败与非 2xx 记录日志，不抛错", async () => {
  const logError = mock(() => {});
  const failing = createOpsAlerter({
    senders: [{ name: "fixture", send: async () => { throw new Error("connect refused"); } }],
    dedupeMs: 1,
    logError,
  });
  await expect(failing(alert)).resolves.toBeUndefined();
  const rejected = createOpsAlerter({
    senders: [createWebhookOpsAlertSender({ url: "https://alerts.example/hook", fetcher: async () => new Response(null, { status: 500 }) })],
    dedupeMs: 1,
    logError,
  });
  await expect(rejected({ ...alert, key: "fixture:other" })).resolves.toBeUndefined();
  expect(logError.mock.calls).toEqual([
    ["[ops-alert] 告警发送失败", { key: "fixture:key", sender: "fixture", reason: "connect refused" }],
    ["[ops-alert] 告警发送失败", { key: "fixture:other", sender: "webhook", reason: "HTTP 500" }],
  ]);
});

test("env：空串视为未配置，限流窗口有默认值，非法 URL 与过短密钥拒绝启动", () => {
  const base = { ...process.env };
  const parsed = loadEnv({ ...base, OPS_ALERT_WEBHOOK_URL: "", OPS_ALERT_WEBHOOK_SECRET: " ", OPS_ALERT_DEDUPE_MINUTES: "" });
  expect(parsed.OPS_ALERT_WEBHOOK_URL).toBeUndefined();
  expect(parsed.OPS_ALERT_WEBHOOK_SECRET).toBeUndefined();
  expect(parsed.OPS_ALERT_DEDUPE_MINUTES).toBe(30);
  expect(createOpsAlertSendersFromEnv(parsed)).toEqual([]);
  const configured = loadEnv({ ...base, OPS_ALERT_WEBHOOK_URL: "https://alerts.example/hook", OPS_ALERT_DEDUPE_MINUTES: "5" });
  expect(configured.OPS_ALERT_DEDUPE_MINUTES).toBe(5);
  expect(createOpsAlertSendersFromEnv(configured).map(({ name }) => name)).toEqual(["webhook"]);
  const errorLog = console.error;
  const exitCode = process.exitCode;
  console.error = () => {};
  try {
    expect(() => loadEnv({ ...base, OPS_ALERT_WEBHOOK_URL: "ftp://alerts.example/hook" })).toThrow();
    expect(() => loadEnv({ ...base, OPS_ALERT_WEBHOOK_SECRET: "short" })).toThrow();
    expect(() => loadEnv({ ...base, OPS_ALERT_COMPANY_URL: "https://company.example" })).toThrow();
    expect(() => loadEnv({ ...base, OPS_ALERT_COMPANY_KEY: companyKey })).toThrow();
    expect(() => loadEnv({ ...base, OPS_ALERT_COMPANY_URL: "https://company.example", OPS_ALERT_COMPANY_KEY: "short" })).toThrow();
  } finally {
    console.error = errorLog;
    process.exitCode = exitCode ?? 0;
  }
});

const companyKey = "fixture-company-writer-key";

function companyFetcher(responses: Array<Response | Error>) {
  return mock(async (_url: URL, _init: RequestInit) => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return next;
  });
}

const rpcResult = (result: unknown) => Response.json({ id: 1, result });

test("公司出口：以 RECORD access 登录后调用 fn::ops_alert_report，凭证只出现在 signin 请求", async () => {
  const fetcher = companyFetcher([rpcResult("fixture-token"), rpcResult([{ status: "OK", result: null }])]);
  const sender = createCompanyOpsAlertSender({
    url: "https://company.example", namespace: "company", database: "main", access: "ops_alert_writer", key: companyKey, fetcher,
  });
  await sender.send(alert, occurredAt);
  const [[signinUrl, signin], [queryUrl, query]] = fetcher.mock.calls as unknown as [[URL, RequestInit], [URL, RequestInit]];
  expect(signinUrl.href).toBe("https://company.example/rpc");
  expect(signin.redirect).toBe("error");
  expect(JSON.parse(String(signin.body))).toEqual({
    id: 1, method: "signin", params: [{ NS: "company", DB: "main", AC: "ops_alert_writer", key: companyKey }],
  });
  expect(new Headers(signin.headers).has("Authorization")).toBe(false);
  expect(queryUrl.href).toBe("https://company.example/rpc");
  const headers = new Headers(query.headers);
  expect(headers.get("Authorization")).toBe("Bearer fixture-token");
  expect(headers.get("surreal-ns")).toBe("company");
  expect(headers.get("surreal-db")).toBe("main");
  expect(String(query.body)).not.toContain(companyKey);
  expect(JSON.parse(String(query.body))).toEqual({
    id: 1,
    method: "query",
    params: [OPS_ALERT_REPORT_QUERY, {
      source: "surreal-ck-server", key: "fixture:key", severity: "critical", title: "fixture 告警",
      detail: { count: 6 }, occurred_at: "2026-12-05T00:00:00.000Z",
    }],
  });
});

test("公司出口：兼容对象形式令牌；登录拒绝、语句 ERR 与网络错误都抛错且不含凭证", async () => {
  const config = { url: "https://company.example/", namespace: "company", database: "main", access: "ops_alert_writer", key: companyKey };
  const ok = companyFetcher([rpcResult({ access: "fixture-access" }), rpcResult([{ status: "OK" }])]);
  await createCompanyOpsAlertSender({ ...config, fetcher: ok }).send(alert, occurredAt);
  expect(new Headers(ok.mock.calls[1]![1].headers).get("Authorization")).toBe("Bearer fixture-access");

  const cases: Array<[Array<Response | Error>, string]> = [
    [[Response.json({ id: 1, error: { code: -32000, message: `bad key ${companyKey}` } })], "signin 被拒绝"],
    [[new Response(null, { status: 502 })], "signin HTTP 502"],
    [[rpcResult(null)], "signin 未返回令牌"],
    [[rpcResult("fixture-token"), rpcResult([])], "ops_alert 写入失败"],
    [[rpcResult("fixture-token"), rpcResult([{}])], "ops_alert 写入失败"],
    [[rpcResult("fixture-token"), rpcResult([{ status: "ERR", result: "permission denied" }])], "ops_alert 写入失败"],
    [[rpcResult("fixture-token"), new Error("connect refused")], "connect refused"],
  ];
  for (const [responses, reason] of cases) {
    const failing = createCompanyOpsAlertSender({ ...config, fetcher: companyFetcher(responses) });
    const error = await failing.send(alert, occurredAt).then(() => undefined, (cause: unknown) => cause as Error);
    expect(error?.message).toBe(reason);
    expect(error?.message).not.toContain(companyKey);
  }
});

test("默认出口是公司系统，webhook 为可选第二出口；一个出口失败不影响另一个", async () => {
  const base = { ...process.env };
  const both = loadEnv({
    ...base, OPS_ALERT_COMPANY_URL: "https://company.example", OPS_ALERT_COMPANY_KEY: companyKey,
    OPS_ALERT_COMPANY_NS: "", OPS_ALERT_COMPANY_DB: "", OPS_ALERT_COMPANY_ACCESS: "", OPS_ALERT_WEBHOOK_URL: "https://alerts.example/hook",
  });
  expect([both.OPS_ALERT_COMPANY_NS, both.OPS_ALERT_COMPANY_DB, both.OPS_ALERT_COMPANY_ACCESS]).toEqual(["company", "main", "ops_alert_writer"]);
  expect(createOpsAlertSendersFromEnv(both).map(({ name }) => name)).toEqual(["company", "webhook"]);
  expect(createOpsAlertSendersFromEnv({ ...both, OPS_ALERT_WEBHOOK_URL: undefined }).map(({ name }) => name)).toEqual(["company"]);

  const logError = mock(() => {});
  const { sender, send } = recordingSender();
  const sendAlert = createOpsAlerter({
    senders: [{ name: "company", send: async () => { throw new Error("ops_alert 写入失败"); } }, sender],
    dedupeMs: 1,
    logError,
  });
  await expect(sendAlert(alert)).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
  expect(logError.mock.calls).toEqual([["[ops-alert] 告警发送失败", { key: "fixture:key", sender: "company", reason: "ops_alert 写入失败" }]]);
});

test("出口前脱敏限长：敏感字段替换，key/title ≤200，detail ≤4KB", async () => {
  const sanitized = sanitizeOpsAlert({
    key: "k".repeat(300),
    severity: "warning",
    title: "t".repeat(300),
    detail: { apiKey: "pdl_live_x", nested: { webhook_secret: "s", Authorization: "Bearer x", ok: "x".repeat(800) }, list: [{ token: "t" }] },
  });
  expect(sanitized.key).toHaveLength(200);
  expect(sanitized.title).toHaveLength(200);
  expect(sanitized.detail).toEqual({
    apiKey: "[已脱敏]",
    nested: { webhook_secret: "[已脱敏]", Authorization: "[已脱敏]", ok: `${"x".repeat(499)}…` },
    list: [{ token: "[已脱敏]" }],
  });
  const huge = sanitizeOpsAlert({ ...alert, detail: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, "y".repeat(400)])) });
  expect(new TextEncoder().encode(JSON.stringify(huge.detail)).length).toBeLessThanOrEqual(4_096);
  expect(huge.detail.truncated).toBe(true);

  const { sender, send } = recordingSender();
  await createOpsAlerter({ senders: [sender], dedupeMs: 1 })({ ...alert, detail: { secret: "s" } });
  expect(send.mock.calls[0]![0].detail).toEqual({ secret: "[已脱敏]" });
});

test("失败独立补投，成功的出口保持去重，补投成功才开始计时", async () => {
  const retries: (() => Promise<void>)[] = [];
  let company = 0, webhook = 0;
  const notify = createOpsAlerter({
    dedupeMs: 1_800_000, logError: () => {}, retry: task => { retries.push(task); },
    senders: [
      { name: "company", send: async () => { if (++company === 1) throw new Error("offline"); } },
      { name: "webhook", send: async () => { webhook++; } },
    ],
  });
  await notify(alert);
  expect(retries).toHaveLength(1);
  await retries[0]!();
  await notify(alert);
  expect([company, webhook]).toEqual([2, 1]);
});

test("同键再次触发不受失败限流，迟到的定时重试不重复发送", async () => {
  const retries: (() => Promise<void>)[] = [];
  let calls = 0;
  const notify = createOpsAlerter({
    dedupeMs: 1_800_000, logError: () => {}, retry: task => { retries.push(task); },
    senders: [{ name: "company", send: async () => { if (++calls === 1) throw new Error("offline"); } }],
  });
  await notify(alert);
  await notify(alert);
  expect(calls).toBe(2);
  await retries[0]!();
  expect(calls).toBe(2);
});
