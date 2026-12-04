import { expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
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
  const persist = mock(async () => {});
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
  const persist = mock(async () => {});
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
  const persist = mock(async () => {});
  const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist });
  const [timestamp, valid] = sign(body).split(";");
  const invalid = `h1=${"0".repeat(64)}`;
  expect((await app.fetch(request(body, `${timestamp};${invalid};${valid}`))).status).toBe(200);
  expect((await app.fetch(request(body, `${timestamp};${valid};${invalid}`))).status).toBe(200);
  expect(persist).toHaveBeenCalledTimes(2);
});

test("验签成功但请求体格式无效时返回 400 且不写库", async () => {
  const persist = mock(async () => {});
  const app = createPaddleWebhookRoutes({ environment: "sandbox", secret, persist });
  for (const payload of ["invalid-json", JSON.stringify({ event_id: "evt_fixture" })]) {
    expect((await app.fetch(request(payload, sign(payload)))).status).toBe(400);
  }
  expect(persist).not.toHaveBeenCalled();
});
