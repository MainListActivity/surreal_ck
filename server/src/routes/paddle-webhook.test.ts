import { expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createPaddleWebhookMonitor } from "../billing/paddle-webhook-monitor";
import { createOpsAlerter } from "../ops-alert/ops-alert";
import { createPaddleWebhookRoutes } from "./paddle-webhook";

const path = "/api/billing/paddle/webhook";
const secret = "fixture-paddle-webhook-secret";
const fixture = {
  event_id: "evt_fixture",
  event_type: "adjustment.created",
  occurred_at: "2026-12-03T01:02:03.456789Z",
  notification_id: "ntf_fixture",
  data: { id: "adj_fixture", reason: "退款" },
};
const body = `${JSON.stringify(fixture, null, 2)}\n`;

function sign(payload: string, ts = Math.floor(Date.now() / 1000)) {
  const digest = createHmac("sha256", secret).update(`${ts}:${payload}`).digest("hex");
  return `ts=${ts};h1=${digest}`;
}

function request(payload: string, signature: string) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Paddle-Signature": signature, "Content-Type": "application/json" },
    body: payload,
  });
}

test("验签使用原始 UTF-8 字节，原样接收通知 data", async () => {
  const persist = mock(async () => ({ billingCountryQueued: false }));
  const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist });
  const signature = sign(body);
  expect((await app.fetch(request(body, signature))).status).toBe(200);
  expect(persist).toHaveBeenCalledTimes(1);
  expect(persist).toHaveBeenCalledWith("sandbox", { event: {
    ...fixture,
    occurred_at: expect.anything(),
  } }, expect.any(AbortSignal));

  expect((await app.fetch(request(JSON.stringify(fixture), signature))).status).toBe(401);
  expect(persist).toHaveBeenCalledTimes(1);
});

test("签名错误、缺失或时间戳超窗均返回 401 且不写库", async () => {
  const persist = mock(async () => ({ billingCountryQueued: false }));
  const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist });
  const ts = Math.floor(Date.now() / 1000);
  for (const header of [
    "",
    `ts=${ts};h1=${"0".repeat(64)}`,
    `ts=${ts};h1=bad-hex`,
    `ts=${ts};${sign(body, ts)}`,
    sign(body, ts - 301),
    sign(body, ts + 301),
  ]) {
    expect((await app.fetch(request(body, header))).status).toBe(401);
  }
  expect(persist).not.toHaveBeenCalled();
});

test("同时提供多个 h1 时接受任意匹配的签名", async () => {
  const persist = mock(async () => ({ billingCountryQueued: false }));
  const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist });
  const [timestamp, valid] = sign(body).split(";");
  const invalid = `h1=${"0".repeat(64)}`;
  expect((await app.fetch(request(body, `${timestamp};${invalid};${valid}`))).status).toBe(200);
  expect((await app.fetch(request(body, `${timestamp};${valid};${invalid}`))).status).toBe(200);
  expect(persist).toHaveBeenCalledTimes(2);
});

test("验签成功但请求体格式无效时返回 400 且不写库", async () => {
  const persist = mock(async () => ({ billingCountryQueued: false }));
  const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist });
  for (const payload of ["invalid-json", JSON.stringify({ event_id: "evt_fixture" })]) {
    expect((await app.fetch(request(payload, sign(payload)))).status).toBe(400);
  }
  expect(persist).not.toHaveBeenCalled();
});

test("签名失败与处理 5xx 分钟计数独立，超过连续阈值才告警，成功或空档后重新计数", async () => {
  const minuteMs = 60_000;
  let now = 0;
  let storeFails = true;
  const alert = mock(() => {});
  const app = createPaddleWebhookRoutes({
    environment: "sandbox", secret,
    persist: async () => {
      if (storeFails) throw new Error("fixture");
      return { billingCountryQueued: false };
    },
    recordOutcome: createPaddleWebhookMonitor(() => now, alert),
  });
  const badSignature = () => app.fetch(request(body, ""));
  const signed = () => app.fetch(request(body, sign(body)));
  for (let i = 0; i < 5; i++) {
    expect((await badSignature()).status).toBe(401);
    expect((await signed()).status).toBe(500);
  }
  expect(alert).not.toHaveBeenCalled();
  now += minuteMs;
  await badSignature();
  await badSignature();
  await signed();
  expect(alert.mock.calls).toEqual([
    [{ kind: "signature", minute: "1970-01-01T00:01:00.000Z", count: 1, consecutive: 6 }],
    [{ kind: "processing", minute: "1970-01-01T00:01:00.000Z", count: 1, consecutive: 6 }],
  ]);
  expect((await app.fetch(request("invalid-json", sign("invalid-json")))).status).toBe(400);
  storeFails = false;
  expect((await signed()).status).toBe(200);
  now += minuteMs;
  for (let i = 0; i < 5; i++) await badSignature();
  now += 2 * minuteMs;
  for (let i = 0; i < 5; i++) await badSignature();
  expect(alert).toHaveBeenCalledTimes(2);
  await badSignature();
  expect(alert).toHaveBeenLastCalledWith({
    kind: "signature", minute: "1970-01-01T00:04:00.000Z", count: 6, consecutive: 6,
  });
});

test("入库后只在排入账单国家回填时唤醒后台，且不等待回填", async () => {
  let queued = true;
  const persist = mock(async () => ({ billingCountryQueued: queued }));
  const requestBillingCountry = mock(() => {});
  const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist, requestBillingCountry });
  expect((await app.fetch(request(body, sign(body)))).status).toBe(200);
  expect(requestBillingCountry).toHaveBeenCalledTimes(1);
  queued = false;
  expect((await app.fetch(request(body, sign(body)))).status).toBe(200);
  expect(requestBillingCountry).toHaveBeenCalledTimes(1);
});

test("连续失败告警外发失败时只记日志，webhook 响应不受影响", async () => {
  const logError = mock(() => {});
  const send = mock(async () => { throw new Error("webhook down"); });
  const sendAlert = createOpsAlerter({ senders: [{ name: "fixture", send }], dedupeMs: 60_000, logError });
  const app = createPaddleWebhookRoutes({
    environment: "sandbox", secret,
    recordOutcome: createPaddleWebhookMonitor(() => 0, (details) => void sendAlert({
      key: `paddle-webhook:consecutive-failures:${details.kind}`, severity: "critical", title: "fixture", detail: details,
    })),
  });
  for (let i = 0; i < 8; i++) expect((await app.fetch(request(body, ""))).status).toBe(401);
  await Bun.sleep(0);
  expect(send).toHaveBeenCalledTimes(1);
  expect(logError).toHaveBeenCalledTimes(1);
});
