import { expect, mock, test } from "bun:test";
import { Hono } from "hono";
import {
  CSP_REPORT_PATH,
  MEETING_GUEST_MAX_BYTES,
  PUBLIC_ACTION,
  ROSTER_VERIFY_DENIED,
  ROSTER_VERIFY_MAX_BYTES,
  TRIAL_PATH,
} from "@surreal-ck/shared/public-entry";
import edge from "../../../cloudflare/edge-proxy";
import { TURNSTILE_TEST_SECRETS } from "../config/check-release-env";
import { env } from "../env";
import { HttpError } from "../http-error";
import { handleError } from "../middleware/error";
import { createTrialRequestRoutes, trialRequestCors } from "../routes/trial-request";
import { createPublicProtection, createSiteverify } from "./protection";

test("Siteverify 校验 action、hostname、失败和并发重放", async () => {
  const good = { success: true, hostname: "app.example", action: PUBLIC_ACTION.roster };
  const fixtures = [
    Response.json(good),
    Response.json({ ...good, hostname: "other.example" }),
    Response.json({ ...good, action: PUBLIC_ACTION.guest }),
    Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] }),
    Response.json({ success: false, "error-codes": ["invalid-input-response"] }),
    new Response("upstream error", { status: 503 }),
  ];
  const request = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(String(init?.body)).toContain("remoteip=192.0.2.1");
    return fixtures.shift()!;
  }, { preconnect: fetch.preconnect });
  const verify = createSiteverify("fixture", ["app.example"], request);
  const check = (token: unknown) => verify(token, PUBLIC_ACTION.roster, "192.0.2.1");
  expect(await check(null)).toBe(false);
  expect(await check("x".repeat(2049))).toBe(false);
  expect(await Promise.all([check("valid"), check("valid")])).toEqual([true, false]);
  for (const token of ["hostname", "action", "expired", "fake", "upstream"]) expect(await check(token)).toBe(false);
  expect(fixtures).toHaveLength(0);
  expect(await createSiteverify(undefined, ["app.example"], request)("token", PUBLIC_ACTION.roster, "192.0.2.1")).toBe(false);
});

test("源站目标预算在业务处理前拒绝请求，窗口过期后恢复", async () => {
  let processed = 0;
  let source = "source";
  let time = 0;
  const protection = createPublicProtection({ enabled: true, verify: async () => true, source: () => source, now: () => time });
  const path = "/api/meeting/roster/verify";
  const app = new Hono().post(path, async c =>
    await protection.challenge(c, PUBLIC_ACTION.roster, "opaque", "fixture", () => new HttpError(401, "denied", "凭证无效"))
    ?? c.json({ hits: ++processed }));
  for (let i = 0; i < 8; i++) expect((await app.request(path, { method: "POST" })).status).toBe(200);
  source = "alternate";
  const limit = await app.request(path, { method: "POST" });
  expect(limit.status).toBe(429);
  expect(limit.headers.get("retry-after")).toBe("60");
  expect(processed).toBe(8);
  time = 60_000;
  expect((await app.request(path, { method: "POST" })).status).toBe(200);
});

test("边缘超限先于 origin 转发，覆盖公告且预算键不含邀请凭证", async () => {
  const keys: string[] = [];
  const limiter = { limit: async ({ key }: { key: string }) => {
    keys.push(key);
    return { success: false };
  } };
  const env = {
    ORIGIN_BASE_URL: "https://origin.example",
    EDGE_PROXY_SECRET: "fixture",
    PUBLIC_ENTRY_LIMIT: limiter,
    PUBLIC_MEETING_LIMIT: limiter,
  };
  for (const [path, method] of [
    ["/api/claims-portal/workspace/private-token/session", "POST"],
    ["/api/meeting/roster/verify", "POST"],
    ["/api/public/announcements/case-a?summary=1", "GET"],
  ]) {
    const request = new Request("https://app.example" + path, {
      method, headers: { "cf-connecting-ip": "192.0.2.1" },
    });
    const response = await edge.fetch(request, env);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(response.headers.get("content-security-policy-report-only")).toContain("frame-ancestors 'none'");
  }
  expect(keys).toEqual(["claims:192.0.2.1", "roster:192.0.2.1", "announcements:192.0.2.1"]);

});

test("Worker 原样转发分片的会议请求字节，并拒绝超出各入口上限的请求", async () => {
  const forwarded: { origin: string | null; bytes: Uint8Array }[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    forwarded.push({ origin: request.headers.get("origin"), bytes: await request.bytes() });
    return new Response(null, { status: 204 });
  } });
  const limiter = { limit: async () => ({ success: true }) };
  const env = { ORIGIN_BASE_URL: upstream.url.href, EDGE_PROXY_SECRET: "fixture", PUBLIC_ENTRY_LIMIT: limiter, PUBLIC_MEETING_LIMIT: limiter };
  const origin = "https://app.example";
  const roster = "/api/meeting/roster/verify";
  const guest = "/api/meeting/v2/guest";
  const send = (path: string, bytes: Uint8Array) => edge.fetch(new Request(origin + path, {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 1));
        controller.enqueue(bytes.subarray(1));
        controller.close();
      },
    }),
  }), env);
  try {
    const encoder = new TextEncoder();
    const rosterBody = encoder.encode(' {"pass":"fixture", "check":"校对值", "turnstileToken":"test"}');
    const guestBody = encoder.encode(JSON.stringify({ op: "signal", sdp: "a".repeat(9000) }));
    expect((await send(roster, rosterBody)).status).toBe(204);
    expect((await send(guest, guestBody)).status).toBe(204);
    expect(forwarded).toEqual([{ origin, bytes: rosterBody }, { origin, bytes: guestBody }]);

    const denied = await send(roster, new Uint8Array(ROSTER_VERIFY_MAX_BYTES + 1));
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: ROSTER_VERIFY_DENIED });
    const tooLarge = await send(guest, new Uint8Array(MEETING_GUEST_MAX_BYTES + 1));
    expect(tooLarge.status).toBe(403);
    expect(forwarded).toHaveLength(2);
  } finally {
    upstream.stop(true);
  }
});

test("Worker 原样转发 Paddle-Signature 和分片的通知字节", async () => {
  const path = "/api/billing/paddle/webhook";
  const signature = `ts=1796328000;h1=${"a".repeat(64)};h1=${"b".repeat(64)}`;
  const body = new TextEncoder().encode(' { "data": { "note": "退款" } }\n');
  const forwarded: { path: string; signature: string | null; body: Uint8Array }[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    forwarded.push({
      path: new URL(request.url).pathname,
      signature: request.headers.get("Paddle-Signature"),
      body: await request.bytes(),
    });
    return new Response(null, { status: 200 });
  } });
  const limit = mock(async () => ({ success: false }));
  try {
    const response = await edge.fetch(new Request(`https://app.example${path}`, {
      method: "POST",
      headers: { "Paddle-Signature": signature, "Content-Type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(body.subarray(0, 25));
          controller.enqueue(body.subarray(25));
          controller.close();
        },
      }),
    }), {
      ORIGIN_BASE_URL: upstream.url.href,
      EDGE_PROXY_SECRET: "fixture",
      PUBLIC_ENTRY_LIMIT: { limit },
      PUBLIC_MEETING_LIMIT: { limit },
    });
    expect(response.status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
    expect(forwarded).toEqual([{ path: `/__surreal_ck_hono${path}`, signature, body }]);
  } finally {
    upstream.stop(true);
  }
});

test("Worker 转发 CSP 报告 preflight 与 POST，并携带可信公开 Host", async () => {
  const forwarded: { method: string; path: string; host: string | null; proto: string | null; secret: string | null; body: string }[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    forwarded.push({
      method: request.method,
      path: new URL(request.url).pathname,
      host: request.headers.get("x-surreal-ck-public-host"),
      proto: request.headers.get("x-surreal-ck-public-proto"),
      secret: request.headers.get("x-edge-proxy-secret"),
      body: await request.text(),
    });
    return new Response(null, {
      status: 204,
      headers: { "access-control-allow-origin": "https://www.maplayer.top" },
    });
  } });
  const keys: string[] = [];
  const limiter = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } };
  const env = { ORIGIN_BASE_URL: upstream.url.href, EDGE_PROXY_SECRET: "fixture", PUBLIC_ENTRY_LIMIT: limiter, PUBLIC_MEETING_LIMIT: limiter };
  try {
    const preflight = await edge.fetch(new Request(`https://l.maplayer.top${CSP_REPORT_PATH}`, {
      method: "OPTIONS",
      headers: { origin: "https://www.maplayer.top", "access-control-request-method": "POST", "cf-connecting-ip": "192.0.2.1" },
    }), env);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://www.maplayer.top");
    expect(keys).toEqual([]);

    const body = JSON.stringify({ "csp-report": { "document-uri": "https://www.maplayer.top/", "violated-directive": "script-src", "blocked-uri": "inline" } });
    const post = await edge.fetch(new Request(`https://l.maplayer.top${CSP_REPORT_PATH}`, {
      method: "POST",
      headers: { origin: "https://www.maplayer.top", "content-type": "application/csp-report", "cf-connecting-ip": "192.0.2.1" },
      body,
    }), env);
    expect(post.status).toBe(204);
    expect(keys).toHaveLength(2);
    expect(forwarded).toEqual([
      { method: "OPTIONS", path: `/__surreal_ck_hono${CSP_REPORT_PATH}`, host: "l.maplayer.top", proto: "https", secret: "fixture", body: "" },
      { method: "POST", path: `/__surreal_ck_hono${CSP_REPORT_PATH}`, host: "l.maplayer.top", proto: "https", secret: "fixture", body },
    ]);
  } finally {
    upstream.stop(true);
  }
});

test("Worker 保留名册会议 Upgrade、Origin 与作用域 Cookie，重连票据共用路径预算", async () => {
  const origin = "https://app.example";
  const publicRoot = "/api/meeting/roster";
  const adminStream = "/api/workspaces/fixture/roster-meetings/roster_meeting%3Aa/stream";
  const forwarded: { path: string; upgrade: string | null; origin: string | null; cookie: string | null; body: string }[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    forwarded.push({
      path: url.pathname + url.search, upgrade: request.headers.get("upgrade"),
      origin: request.headers.get("origin"), cookie: request.headers.get("cookie"), body: await request.text(),
    });
    return new Response(null, { status: 204 });
  } });
  const keys: string[] = [];
  const limiter = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } };
  const env = { ORIGIN_BASE_URL: upstream.url.href, EDGE_PROXY_SECRET: "fixture", PUBLIC_ENTRY_LIMIT: limiter, PUBLIC_MEETING_LIMIT: limiter };
  const cookie = "__Secure-meeting-roster-f00d1234=fixture-session";
  try {
    const paths = [
      `${publicRoot}/stream?meeting=roster_meeting%3Aa`,
      `${publicRoot}/stream?meeting=roster_meeting%3Aa&token=opaque-reconnect`,
      `${adminStream}?token=opaque-admin`,
    ];
    for (const path of paths) {
      expect((await edge.fetch(new Request(origin + path, {
        headers: { origin, cookie, upgrade: "websocket", connection: "Upgrade", "cf-connecting-ip": "192.0.2.1" },
      }), env)).status).toBe(204);
    }
    const tokenBody = JSON.stringify({ meetingId: "roster_meeting:a" });
    expect((await edge.fetch(new Request(origin + publicRoot + "/stream-token", {
      method: "POST", headers: { origin, cookie, "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" }, body: tokenBody,
    }), env)).status).toBe(204);
    expect(forwarded).toEqual([
      ...paths.map((path) => ({ path: "/__surreal_ck_hono" + path, upgrade: "websocket", origin, cookie, body: "" })),
      { path: "/__surreal_ck_hono" + publicRoot + "/stream-token", upgrade: null, origin, cookie, body: tokenBody },
    ]);
    expect(keys).toHaveLength(6);
    expect(keys.slice(0, 2)).toEqual(keys.slice(2, 4));
    expect(keys[0]).toBe("roster:192.0.2.1");
    expect(keys[4]).toBe(keys[0]!);
    expect(keys[5]).not.toBe(keys[1]!);
  } finally {
    upstream.stop(true);
  }
});

test("CSP 报告端点在源站使用更严格的目标限流", async () => {
  const { traffic } = createPublicProtection({ enabled: true, source: () => "192.0.2.1" });
  const app = new Hono().use("*", traffic).post(CSP_REPORT_PATH, (c) => c.body(null, 204));
  for (let i = 0; i < 30; i++) {
    expect((await app.request(CSP_REPORT_PATH, { method: "POST" })).status).toBe(204);
  }
  expect((await app.request(CSP_REPORT_PATH, { method: "POST" })).status).toBe(429);
});

test("公开公告全文与摘要共享源站限流预算", async () => {
  const { traffic } = createPublicProtection({ enabled: true, source: () => "192.0.2.1" });
  const app = new Hono().use("*", traffic).get("/api/public/announcements/:slug", (c) => c.json({}));
  const path = "/api/public/announcements/case-a";
  for (let i = 0; i < 120; i++) expect((await app.request(path)).status).toBe(200);
  expect((await app.request(`${path}?summary=1`)).status).toBe(429);
  expect((await app.request("/api/public/announcements/case-b")).status).toBe(200);
});

test("试用申请仅在通过校验后转发，联系人放入联系字段", async () => {
  const origin = "https://www.example";
  const sent: Array<Record<string, unknown>> = [];
  const request = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: { id: "a".repeat(64) } }, { status: 202 });
  }, { preconnect: fetch.preconnect });
  const protection = createPublicProtection({ enabled: true, verify: async token => token === "verified" });
  const app = new Hono().onError(handleError).use(TRIAL_PATH, trialRequestCors(origin))
    .route("/", createTrialRequestRoutes({ origin, feedbackUrl: "https://feedback.example/api/feedback/test", request, protection }));
  const data = { organization: "测试机构", name: "张三", contact: "contact@example.test",
    scenes: ["债权人会议"], requestKey: crypto.randomUUID() };
  const submit = (fields: object) => app.request(TRIAL_PATH, {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(fields),
  });
  expect((await submit(data)).status).toBe(403);
  expect((await submit({ ...data, name: "测".repeat(51), turnstileToken: "verified" })).status).toBe(400);
  expect(sent).toHaveLength(0);
  const response = await submit({ ...data, turnstileToken: "verified" });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ receipt: "a".repeat(64) });
  expect(response.headers.get("access-control-allow-origin")).toBe(origin);
  expect(sent).toEqual([{
    requestKey: data.requestKey, text: "官网试用申请\n机构：测试机构\n场景：债权人会议",
    page: "https://www.example/zh/trial/", contact: "联系人：张三\n联系方式：contact@example.test",
  }]);

  // 英文早期体验表单的场景被接受，来源页面记为 /early-access/；白名单外的场景被拒绝。
  const english = { ...data, scenes: ["Private Cloud deployment"], requestKey: crypto.randomUUID(), turnstileToken: "verified" };
  expect((await submit(english)).status).toBe(202);
  expect(sent.at(-1)?.page).toBe("https://www.example/early-access/");
  expect((await submit({ ...english, scenes: ["Anything else"], requestKey: crypto.randomUUID() })).status).toBe(400);
});

test("生产运行期拒绝全部官方 Turnstile 测试 secret，且不请求 Cloudflare", async () => {
  const errSpy = mock(() => {});
  const originalError = console.error;
  const siteverifyRequest = Object.assign(mock(async () => Response.json({ success: true })), { preconnect: fetch.preconnect });
  console.error = errSpy;
  try {
    for (const secret of TURNSTILE_TEST_SECRETS) {
      const protection = createPublicProtection({ source: () => "192.0.2.1", siteverifyRequest, environment: {
        ...env, DEPLOYMENT_MODE: "saas", NODE_ENV: "production", TURNSTILE_SECRET: secret, TURNSTILE_HOSTNAMES: "app.example",
      } });
      const app = new Hono().onError(handleError).post("/verify", async (c) =>
        await protection.challenge(c, PUBLIC_ACTION.claims, "target", "XXXX.DUMMY.TOKEN.test",
          () => new HttpError(401, "denied", "denied")) ?? c.json({ ok: true }));
      expect((await app.request("/verify", { method: "POST" })).status).toBe(401);
    }
    expect(errSpy).toHaveBeenCalledTimes(TURNSTILE_TEST_SECRETS.length);
    expect(siteverifyRequest).not.toHaveBeenCalled();
  } finally {
    console.error = originalError;
  }
});
