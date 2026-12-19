import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudRevocationCommand } from "@surreal-ck/shared/delivery-cloud-authorization";
import { encryptCredential } from "@surreal-ck/shared/delivery-credential-upload";
import { DeliveryCredentialVault } from "@surreal-ck/shared/delivery-credential-vault";
import {
  DELIVERY_MAX_CIPHERTEXT_BYTES, deliveryControlPaths, deliveryUploadPaths, type DeliveryLease,
} from "@surreal-ck/shared/delivery-order";
import { createDeliveryControlClient, createDeliveryUploadHandler } from "@surreal-ck/shared/delivery-upload-service";
import { authorization, clouds, grants, leaseToken, orderId, orderToken, output } from "./cloud/fixtures";
import { planFor } from "./cloud/plan";
import { runDeliveryLoop, uploadRateLimit } from "./resident";

const origin = "https://l.maplayer.top";
const token = "f".repeat(64);
const sentinel = "fixture-plaintext-never-echoed";

test("空领取指数退避并限制抖动，领取到订单即重置，推进成功后立即继续", async () => {
  const stop = new AbortController();
  const delays: number[] = [];
  const stages = [
    "empty", "empty", "empty", "empty", "empty", "empty", "claimed-error", "empty", "empty", "advanced", "empty",
  ];
  let errors = 0;
  await runDeliveryLoop({
    runStage: async (_signal, onClaimed) => {
      const stage = stages.shift();
      if (stage === "empty") return false;
      onClaimed();
      if (stage === "claimed-error") throw new Error("fixture checkpoint failure");
      return true;
    },
    sweep: async () => {},
    stop: stop.signal,
    abortStage: stop.signal,
    onStageError: () => { errors++; },
    onSweepError: () => {},
    wait: async ms => {
      delays.push(ms);
      if (!stages.length || delays.length > 10) stop.abort();
    },
  });
  const bounds = [
    [2_000, 2_400], [3_200, 4_800], [6_400, 9_600], [12_800, 19_200], [25_600, 38_400],
    [51_200, 76_800], [2_000, 2_400], [2_000, 2_400], [3_200, 4_800], [2_000, 2_400],
  ] as const;
  expect(delays).toHaveLength(bounds.length);
  expect(errors).toBe(1);
  delays.forEach((ms, i) => {
    expect(ms).toBeGreaterThanOrEqual(bounds[i]![0]);
    expect(ms).toBeLessThanOrEqual(bounds[i]![1]);
  });
});

test("后台 sweep 只在启动和配置间隔后运行", async () => {
  const stop = new AbortController();
  let fakeNow = 0;
  let sweeps = 0;
  await runDeliveryLoop({
    runStage: async () => false,
    sweep: async () => { sweeps++; },
    stop: stop.signal,
    abortStage: stop.signal,
    onStageError: () => {},
    onSweepError: () => {},
    pollMs: 10_000,
    maxPollMs: 10_000,
    sweepMs: 100_000,
    now: () => fakeNow,
    wait: async ms => {
      fakeNow += ms;
      if (fakeNow > 101_000) stop.abort();
    },
  });
  expect(sweeps).toBe(2);
});

test("连续 stage 错误指数退避并在 60 秒窗口内合并错误日志", async () => {
  const stop = new AbortController();
  const delays: number[] = [];
  let errors = 0;
  await runDeliveryLoop({
    runStage: async () => { throw new Error("fixture control plane unreachable"); },
    sweep: async () => {},
    stop: stop.signal,
    abortStage: stop.signal,
    onStageError: () => { errors++; },
    onSweepError: () => {},
    wait: async ms => {
      delays.push(ms);
      if (delays.length >= 7) stop.abort();
    },
  });
  // 围栏/控制面 outage 期间连续失败：日志 60 秒窗口合并，测试中时间未推进故只记首次。
  expect(errors).toBe(1);
  // 首次错误保持快轮询（可能是瞬时抖动），其后连续错误按 idle 退避翻倍。
  expect(delays[0]!).toBeLessThan(3_000);
  expect(delays[1]!).toBeLessThan(3_000);
  expect(delays[3]!).toBeGreaterThan(delays[1]!);
  expect(delays[5]!).toBeGreaterThan(delays[3]!);
});

test("控制面 503 按 Retry-After 退避并继续轮询，而不是终止常驻服务", async () => {
  const stop = new AbortController();
  const delays: number[] = [];
  let calls = 0;
  let errors = 0;
  const control = createDeliveryControlClient({
    baseUrl: "https://delivery.example",
    token,
    fetch: async () => {
      calls++;
      return new Response(null, { status: 503, headers: { "Retry-After": "5" } });
    },
  });
  await runDeliveryLoop({
    runStage: async () => {
      await control.claim();
      return false;
    },
    sweep: async () => {},
    stop: stop.signal,
    abortStage: stop.signal,
    onStageError: () => { errors++; },
    onSweepError: () => {},
    wait: async ms => {
      delays.push(ms);
      if (delays.length >= 3) stop.abort();
    },
  });
  expect(calls).toBe(3);
  expect(errors).toBe(1);
  expect(delays[0]!).toBeGreaterThanOrEqual(4_000);
  expect(delays[1]!).toBeGreaterThanOrEqual(4_000);
  expect(delays[2]!).toBeGreaterThanOrEqual(8_000);
});

test("上传校验来源、过期及一次性票据，拒绝超长流和明文", async () => {
  const root = await mkdtemp(join(tmpdir(), "delivery-upload-"));
  try {
    const vault = new DeliveryCredentialVault(root);
    let deadline = new Date(Date.now() - 1).toISOString();
    let consumed = false;
    const upload = createDeliveryUploadHandler({
      vault, allowedOrigin: origin, allowRequest: uploadRateLimit(),
      control: {
        authorizeUpload: async (_id, _credential, received) => !consumed && received === token ? deadline : null,
        acceptUpload: async () => { consumed = true; return true; },
      },
    });
    const send = (method: string, body?: BodyInit, requestOrigin = origin) => upload(new Request(
      "http://localhost" + deliveryUploadPaths[method === "POST" || method === "OPTIONS" ? "recipient" : "ciphertext"](orderId, orderToken),
      { method, headers: { Origin: requestOrigin, Authorization: `Bearer ${token}` }, body },
    ));
    const permission = await send("OPTIONS");
    expect(permission.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    const foreign = await send("POST", undefined, "https://other.test");
    expect(foreign.status).toBe(403);
    expect(foreign.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect((await send("POST")).status).toBe(401);
    deadline = new Date(Date.now() + 60_000).toISOString();
    const recipient = await (await send("POST")).json() as { recipient: string };
    expect(recipient.recipient).toStartWith("age1");
    const oversized = new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(DELIVERY_MAX_CIPHERTEXT_BYTES));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    } });
    expect((await send("PUT", oversized)).status).toBe(413);
    const plaintext = await send("PUT", sentinel);
    expect(plaintext.status).toBe(400);
    expect(await plaintext.text()).toBe("");
    const ciphertext = await encryptCredential(recipient.recipient, { secret: sentinel });
    const accepted = await send("PUT", new Uint8Array(ciphertext));
    expect(accepted.status).toBe(204);
    expect(await accepted.text()).toBe("");
    expect((await send("PUT", new Uint8Array(ciphertext))).status).toBe(401);
    expect((await send("POST")).status).toBe(401);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("凭证流量按代理确认的客户端地址及全局限速", () => {
  let now = 0;
  const allow = uploadRateLimit(() => now);
  const client = (ip: number) => new Request("http://localhost", { headers: { "X-Delivery-Client-IP": `192.0.2.${ip}` } });
  for (let ip = 1; ip <= 10; ip++) {
    const request = client(ip);
    for (let i = 0; i < 60; i++) expect(allow(request)).toBe(true);
    expect(allow(request)).toBe(false);
  }
  expect(allow(client(11))).toBe(false);
  now += 60_000;
  expect(allow(client(1))).toBe(true);
});

test("常驻入口不把明文或 Bearer 写入响应和进程日志", async () => {
  const root = await mkdtemp(join(tmpdir(), "delivery-http-"));
  const portReservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const base = portReservation.url.href;
  const port = portReservation.port;
  await portReservation.stop(true);
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    if (request.headers.get("Authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
    const path = new URL(request.url).pathname;
    if (path === deliveryControlPaths.claim) return Response.json({ lease: null });
    if (path === deliveryControlPaths.authorizeUpload(orderId)) {
      return Response.json({ deadline: new Date(Date.now() + 60_000).toISOString() });
    }
    if (path === deliveryControlPaths.retainCredential(orderId)) return Response.json({ retain: true });
    return new Response(sentinel, { status: 500 });
  } });
  const service = Bun.spawn([process.execPath, "--no-env-file", new URL("./cloud-service.ts", import.meta.url).pathname, "--preflight-only"], {
    env: {
      ...process.env, DELIVERY_STATE_DIR: root, DELIVERY_CONTROL_URL: control.url.href,
      DELIVERY_CONTROL_TOKEN: token, DELIVERY_UPLOAD_PORT: String(port),
      DELIVERY_SSH_CIDR: "203.0.113.8/32", DELIVERY_CLOUD_AUTHORIZATION: "{}",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const logs = Promise.all([new Response(service.stdout).text(), new Response(service.stderr).text()]);
  try {
    const timeout = AbortSignal.timeout(3_000);
    while (!await fetch(new URL("/health", base), { signal: timeout }).then(res => res.ok, () => false)) {
      timeout.throwIfAborted();
      await Bun.sleep(20);
    }
    const headers = { Origin: origin, Authorization: `Bearer ${token}` };
    const recipientUrl = new URL(deliveryUploadPaths.recipient(orderId, orderToken), base);
    const ciphertextUrl = new URL(deliveryUploadPaths.ciphertext(orderId, orderToken), base);
    const expectCors = (response: Response) => {
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(response.headers.get("Vary")).toBe("Origin");
    };
    const missing = await fetch(new URL("/credentials/missing", base), { method: "POST", headers });
    expect(missing.status).toBe(404);
    expectCors(missing);
    const unauthorized = await fetch(recipientUrl, { method: "POST", headers: { Origin: origin } });
    expect(unauthorized.status).toBe(401);
    expectCors(unauthorized);
    const wrongMethod = await fetch(recipientUrl, { headers });
    expect(wrongMethod.status).toBe(405);
    expectCors(wrongMethod);
    const noOrigin = await fetch(recipientUrl, { method: "POST" });
    expect(noOrigin.status).toBe(401);
    expect(noOrigin.headers.has("Access-Control-Allow-Origin")).toBe(false);
    const recipient = await fetch(recipientUrl, { method: "POST", headers });
    expect(recipient.status).toBe(200);
    const recipientBody = await recipient.text();
    const put = (body: BodyInit, requestOrigin = origin) => fetch(ciphertextUrl, {
      method: "PUT", headers: { ...headers, Origin: requestOrigin }, body, keepalive: false,
    });
    const plaintext = await put(sentinel);
    expect(plaintext.status).toBe(400);
    expectCors(plaintext);
    const sizeRejected = await put(new Uint8Array(DELIVERY_MAX_CIPHERTEXT_BYTES + 1));
    expect(sizeRejected.status).toBe(413);
    expectCors(sizeRejected);
    const streamRejected = await put(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(DELIVERY_MAX_CIPHERTEXT_BYTES));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }));
    expect(streamRejected.status).toBe(413);
    expectCors(streamRejected);
    const foreign = await put(new Uint8Array(DELIVERY_MAX_CIPHERTEXT_BYTES + 1), "https://other.test");
    expect(foreign.status).toBe(403);
    expect(foreign.headers.has("Access-Control-Allow-Origin")).toBe(false);
    const ciphertext = await encryptCredential((JSON.parse(recipientBody) as { recipient: string }).recipient, { secret: sentinel });
    const unavailable = await put(new Uint8Array(ciphertext));
    expect(unavailable.status).toBe(503);
    expectCors(unavailable);
    const responses = recipientBody + await plaintext.text() + await sizeRejected.text() + await unavailable.text();
    service.kill("SIGTERM");
    expect(await service.exited).toBe(0);
    for (const forbidden of [sentinel, token]) {
      expect(responses).not.toContain(forbidden);
      expect((await logs).join("")).not.toContain(forbidden);
    }
  } finally {
    if (service.exitCode === null) service.kill("SIGKILL");
    await service.exited;
    await control.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("SIGKILL 后用新租约从持久化的开通回执恢复，不重复开通", async () => {
  const root = await mkdtemp(join(tmpdir(), "delivery-resume-"));
  const checkpointSent = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const releaseCheckpoint = Promise.withResolvers<void>();
  const newLeaseId = crypto.randomUUID();
  const plan = planFor(clouds.aws, { zone: "us-east-1a", image: "image-fixture" },
    "a".repeat(64), "203.0.113.8/32", cloudRevocationCommand(authorization, orderId, clouds.aws, grants.aws));
  const first: DeliveryLease = {
    orderId, stage: "provisioning", checkpoint: 0, credentialId: orderToken, leaseId: leaseToken, cloud: clouds.aws, plan,
    consent: { at: "2026-12-04T00:00:00Z", termsVersion: "fixture", termsHash: "d".repeat(64), planHash: "c".repeat(64) },
    resources: [],
  };
  let lease: DeliveryLease | null = first;
  let leased = false;
  const renewals: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.get("Authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
    const path = new URL(request.url).pathname;
    const body = await request.json() as { leaseId?: string; result?: { kind: string; resources?: unknown } };
    if (path === deliveryControlPaths.claim) {
      if (leased || !lease) return Response.json({ lease: null });
      leased = true;
      return Response.json({ lease });
    }
    if (body.leaseId !== lease?.leaseId) return new Response(null, { status: 409 });
    if (path === deliveryControlPaths.renew(orderId) && body.leaseId) {
      renewals.push(body.leaseId);
      return Response.json({ renewed: true });
    }
    if (path !== deliveryControlPaths.checkpoint(orderId) || body.result?.kind !== "advance") return new Response(null, { status: 400 });
    if (body.leaseId === leaseToken) {
      checkpointSent.resolve();
      await releaseCheckpoint.promise;
      return new Response(null, { status: 503 });
    }
    leased = false;
    if (lease?.stage === "provisioning") {
      if (JSON.stringify(body.result.resources) !== JSON.stringify(output.resource_ids)) return new Response(null, { status: 400 });
      lease = { ...lease, stage: "deploying", checkpoint: 1, resources: output.resource_ids };
      return Response.json({ state: "deploying" });
    }
    if (lease?.stage === "deploying") {
      lease = null;
      completed.resolve();
      return Response.json({ state: "handover" });
    }
    return new Response(null, { status: 400 });
  } });
  const start = () => Bun.spawn([
    process.execPath, "--no-env-file", new URL("./cloud/resume-fixture.ts", import.meta.url).pathname,
    root, server.url.href, token,
  ], { stdout: "pipe", stderr: "pipe" });
  const timeout = AbortSignal.timeout(3_000);
  const timedOut = new Promise<never>((_resolve, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true }));
  const firstWorker = start();
  let secondWorker: ReturnType<typeof start> | undefined;
  try {
    await Promise.race([checkpointSent.promise, timedOut]);
    expect(await readFile(join(root, "orders", orderId, "provisioned.json"), "utf8")).toContain(output.instance_id);
    firstWorker.kill("SIGKILL");
    expect(await firstWorker.exited).toBe(137);
    releaseCheckpoint.resolve();
    lease = { ...first, leaseId: newLeaseId };
    leased = false;
    secondWorker = start();
    await Promise.race([completed.promise, timedOut]);
    secondWorker.kill("SIGTERM");
    expect(await secondWorker.exited).toBe(0);
    expect(await readFile(join(root, "events"), "utf8")).toBe("apply\ninstall\n");
    expect(renewals).toContain(leaseToken);
    expect(renewals).toContain(newLeaseId);
  } finally {
    releaseCheckpoint.resolve();
    for (const worker of [firstWorker, secondWorker]) {
      if (!worker) continue;
      if (worker.exitCode === null) worker.kill("SIGKILL");
      await worker.exited;
    }
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
