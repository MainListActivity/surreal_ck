import { expect, test } from "bun:test";
import type { TrialJobResult } from "@surreal-ck/shared/pro-trial-job";
import { followTrialJob } from "./trial-job";

const jobId = "a".repeat(64);
const policy = { initialDelayMs: 1, maxDelayMs: 2, timeoutMs: 1000 };
const result: TrialJobResult = { state: "active", slug: "trial", startedAt: "2026-01-01", endsAt: "2026-01-08" };

test("只发送一次 POST；后续进度、中间 503 和完成结果全部来自 GET", async () => {
  const cancellation = new AbortController();
  const events: unknown[] = [];
  const replies = [
    Response.json({ state: "running", progress: { stage: "quota" } }),
    Response.json({}, { status: 503 }),
    Response.json({ state: "running", progress: { stage: "templates", completed: 2, total: 5 } }),
    Response.json({ state: "running", progress: { stage: "members" } }),
    Response.json({ state: "running", progress: { stage: "entitlements" } }),
    Response.json({ state: "succeeded", result }),
  ];
  const outcome = await followTrialJob({
    jobId: null,
    post: async () => { events.push("POST"); return Response.json({ jobId }, { status: 202 }); },
    get: async id => { expect(id).toBe(jobId); events.push("GET"); return replies.shift()!; },
    accepted: id => { events.push(id); },
    progress: value => { events.push(value); },
    cancellation: cancellation.signal,
  }, policy);
  expect(outcome).toEqual({ kind: "success", result });
  expect(events).toEqual([
    "POST", jobId, "queued", "GET", { stage: "quota" }, "GET", "GET", { stage: "templates", completed: 2, total: 5 },
    "GET", { stage: "members" }, "GET", { stage: "entitlements" }, "GET",
  ]);
});

test("恢复已登记的任务时只 GET；取消不会再次读取或提交", async () => {
  const cancellation = new AbortController();
  let reads = 0;
  const pending = followTrialJob({
    jobId,
    post: async () => { throw new Error("unexpected POST"); },
    get: async () => {
      reads++;
      return Response.json({ state: "queued" });
    },
    accepted: () => { throw new Error("unexpected registration"); },
    progress: () => { cancellation.abort(); },
    cancellation: cancellation.signal,
  }, policy);
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(reads).toBe(1);
});

test("兼容旧 origin 时不会将 409 当成写请求轮询信号", async () => {
  let posts = 0;
  const outcome = await followTrialJob({
    jobId: null,
    post: async () => { posts++; return Response.json({ error: { code: "trial-provisioning" } }, { status: 409 }); },
    get: async () => { throw new Error("job was not registered"); },
    accepted: () => {},
    progress: () => {},
    cancellation: new AbortController().signal,
  }, policy);
  expect(outcome).toMatchObject({ kind: "error", status: 409, code: "trial-provisioning" });
  expect(posts).toBe(1);
});

test("任务冲突耗尽时返回终态，不发第二次 POST", async () => {
  let posts = 0;
  const outcome = await followTrialJob({
    jobId: null,
    post: async () => { posts++; return Response.json({ jobId }, { status: 202 }); },
    get: async id => {
      expect(id).toBe(jobId);
      return Response.json({ state: "failed", error: {
        status: 409, code: "workspace-provisioning-conflict", message: "请使用原请求重试", retryable: true,
      } });
    },
    accepted: () => {},
    progress: () => {},
    cancellation: new AbortController().signal,
  }, policy);
  expect(outcome).toEqual({ kind: "error", status: 409, code: "workspace-provisioning-conflict", detail: "请使用原请求重试" });
  expect(posts).toBe(1);
});

test("健康的任务轮询保持短间隔，只有服务错误才逐次退避", async () => {
  const waits: number[] = [];
  const replies = [202, 202, 503, 503, 202, 200];
  await followTrialJob({
    jobId,
    post: async () => { throw new Error("unexpected POST"); },
    get: async () => {
      const status = replies.shift();
      if (status === 503) return new Response(null, { status });
      return Response.json(status === 200 ? { state: "succeeded", result } : { state: "running", progress: { stage: "members" } });
    },
    accepted: () => {},
    progress: () => {},
    cancellation: new AbortController().signal,
  }, { ...policy, maxDelayMs: 30 }, async ms => { waits.push(ms); });
  expect(waits).toEqual([1, 1, 1, 2, 1]);
});

test("前两次进度快速跟进，不缩短错误退避或持续加压", async () => {
  const waits: number[] = [];
  const replies = [202, 503, 503, 202, 202, 200];
  await followTrialJob({
    jobId,
    post: async () => { throw new Error("unexpected POST"); },
    get: async () => {
      const status = replies.shift();
      if (status === 503) return new Response(null, { status });
      return Response.json(status === 200 ? { state: "succeeded", result } : { state: "queued" });
    },
    accepted: () => {},
    progress: () => {},
    cancellation: new AbortController().signal,
  }, undefined, async ms => { waits.push(ms); });
  expect(waits).toEqual([300, 1000, 2000, 300, 1000]);
});

test("排队估时只在排队阶段展示，激活期间快速轮询有上限", async () => {
  const wait = { minSeconds: 10, maxSeconds: 15 };
  const states = [
    { state: "queued", wait },
    { state: "queued", wait },
    ...Array.from({ length: 5 }, () => ({ state: "running", progress: { stage: "activation" } })),
    { state: "succeeded", result },
  ];
  const waits: number[] = [];
  const estimates: unknown[] = [];
  await followTrialJob({
    jobId,
    post: async () => { throw new Error("unexpected POST"); },
    get: async () => Response.json(states.shift()),
    accepted: () => {},
    progress: (_, estimate) => { estimates.push(estimate); },
    cancellation: new AbortController().signal,
  }, undefined, async ms => { waits.push(ms); });
  expect(estimates.slice(0, 3)).toEqual([wait, wait, undefined]);
  expect(waits).toEqual([300, 300, 300, 300, 300, 300, 1000]);
});
