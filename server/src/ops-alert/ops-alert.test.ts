import { expect, mock, test } from "bun:test";
import { loadEnv } from "../env";
import {
  OPS_ALERT_SIGNATURE_HEADER,
  createOpsAlertSenderFromEnv,
  createOpsAlerter,
  createWebhookOpsAlertSender,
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
  const sendAlert = createOpsAlerter({ sender, dedupeMs: 30 * 60_000, now: () => now });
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
  expect(createOpsAlertSenderFromEnv({})).toBeUndefined();
  const fetchSpy = mock(globalThis.fetch);
  const original = globalThis.fetch;
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  try {
    const logError = mock(() => {});
    await createOpsAlerter({ sender: createOpsAlertSenderFromEnv({}), dedupeMs: 1, logError })(alert);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  } finally {
    globalThis.fetch = original;
  }
});

test("发送失败与非 2xx 只记日志，不抛错", async () => {
  const logError = mock(() => {});
  const failing = createOpsAlerter({
    sender: { name: "fixture", send: async () => { throw new Error("connect refused"); } },
    dedupeMs: 1,
    logError,
  });
  await expect(failing(alert)).resolves.toBeUndefined();
  const rejected = createOpsAlerter({
    sender: createWebhookOpsAlertSender({ url: "https://alerts.example/hook", fetcher: async () => new Response(null, { status: 500 }) }),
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
  expect(createOpsAlertSenderFromEnv(parsed)).toBeUndefined();
  const configured = loadEnv({ ...base, OPS_ALERT_WEBHOOK_URL: "https://alerts.example/hook", OPS_ALERT_DEDUPE_MINUTES: "5" });
  expect(configured.OPS_ALERT_DEDUPE_MINUTES).toBe(5);
  expect(createOpsAlertSenderFromEnv(configured)?.name).toBe("webhook");
  const errorLog = console.error;
  const exitCode = process.exitCode;
  console.error = () => {};
  try {
    expect(() => loadEnv({ ...base, OPS_ALERT_WEBHOOK_URL: "ftp://alerts.example/hook" })).toThrow();
    expect(() => loadEnv({ ...base, OPS_ALERT_WEBHOOK_SECRET: "short" })).toThrow();
  } finally {
    console.error = errorLog;
    process.exitCode = exitCode ?? 0;
  }
});
