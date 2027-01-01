import { RefillPriority } from "./refill-priority";
import { expect, spyOn, test } from "bun:test";
import type { TrialJobProgress, TrialJobResult, TrialJobStatus } from "@surreal-ck/shared/pro-trial-job";
import type { OpsAlert } from "../ops-alert/ops-alert";
import type { CreateWorkspaceResult } from "./create-workspace";
import type { TrialClaim, TrialStart, TrialStore } from "./pro-trial";
import type { TrialJobStore } from "./pro-trial-job-store";
import { AtomicConflictTimeout } from "../db/atomic-conflict-retry";
import { WorkspaceProvisioningConflict, WorkspaceProvisioningOwnershipLost } from "./provisioning-conflict";
import { ProTrialJobs } from "./pro-trial-jobs";

const input: TrialStart = {
  subject: "owner", email: "", accountKey: "account", name: "Trial", slug: "trial", key: "key", offerRevision: "pro_trial_revision:test",
};
const claim: TrialClaim = {
  id: "pro_trial_claim:test", subject: input.subject, accountId: "billing_account:test", slug: input.slug, name: input.name,
  state: "provisioning", startedAt: "2026-01-01T00:00:00Z", endsAt: "2026-01-08T00:00:00Z",
  offer: { revision: input.offerRevision, resourcePlanKey: "plan", productRevision: "product_plan_revision:test",
    resourceRevision: "quota_plan_revision:test", collections: [], allowance: 0, researchRate: 2, rateRevision: 2,
    capacity: [], reminderHours: [], fixture: true },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function harness(lease: string | null = "claim-lease", interruption?: Error, now?: () => number, alert: (alert: OpsAlert) => Promise<void> = async () => {}, progress: TrialJobProgress = { stage: "templates", completed: 1, total: 3 }) {
  const job = { id: "id", lease: "job-lease", input };
  const delivery = deferred<CreateWorkspaceResult>();
  const firstProgress = deferred<void>();
  const finished = deferred<TrialJobStatus>();
  const deferredJob = deferred<void>();
  let state: TrialJobStatus = { state: "queued" };
  let queued = false;
  let starts = 0;
  const store: TrialJobStore = {
    enqueue: async () => { queued = true; return job.id; },
    take: async () => { if (!queued) return null; queued = false; return job; },
    status: async subject => subject === input.subject ? state : null,
    heartbeat: async () => true,
    progress: async (_, progress: TrialJobProgress) => { state = { state: "running", progress }; firstProgress.resolve(); },
    finish: async (_, result) => { state = result; finished.resolve(result); },
    defer: async () => { deferredJob.resolve(); },
  };
  const trials: TrialStore = {
    reminder: async () => null,
    accounts: async () => [],
    offer: async () => claim.offer,
    claim: async () => ({ claim, lease }),
    status: async () => null,
    finish: async () => {},
  };
  const priority = new RefillPriority(undefined, now);
  const service = new ProTrialJobs(store, trials, {
    createWorkspace: async request => {
      starts++;
      if (interruption) throw interruption;
      await request.onProgress?.(progress);
      return delivery.promise;
    },
  }, now, alert, priority);
  return { service, priority, store, firstProgress, delivery, finished, deferredJob, starts: () => starts };
}

test("登记不启动交付；worker 独立交付，期间可读阶段且不得被其他用户读取", async () => {
  const h = harness();
  expect(await h.service.submit(input)).toEqual({ jobId: "id" });
  expect(h.starts()).toBe(0);
  expect(await h.service.status(input.subject, "id")).toEqual({ state: "queued" });
  const worker = h.service.startWorker();
  try {
    await h.firstProgress.promise;
    expect(await h.service.status(input.subject, "id")).toEqual({ state: "running", progress: { stage: "templates", completed: 1, total: 3 } });
    await expect(h.service.status("other", "id")).rejects.toMatchObject({ status: 404 });
    h.delivery.resolve({ kind: "created", slug: input.slug, dbName: "ws_test", accessToken: null, expiresIn: null });
    const result: TrialJobResult = { slug: claim.slug, startedAt: claim.startedAt, endsAt: claim.endsAt, state: "active" };
    expect(await h.finished.promise).toEqual({ state: "succeeded", result });
    expect(h.starts()).toBe(1);
  } finally {
    worker.stop();
  }
});

test("旧请求正持有 claim 租约时，worker 延后任务而不是重复开通", async () => {
  const h = harness(null);
  await h.service.submit(input);
  const worker = h.service.startWorker();
  try {
    await h.deferredJob.promise;
    expect(h.starts()).toBe(0);
  } finally {
    worker.stop();
  }
});

test("交付错误作为任务终态返回，保留错误码与可重试性", async () => {
  const h = harness();
  await h.service.submit(input);
  const worker = h.service.startWorker();
  try {
    h.delivery.resolve({ kind: "provisioning_error", code: "trial-delivery-pending", message: "internal", slug: input.slug, dbName: "ws_test" });
    expect(await h.finished.promise).toMatchObject({ state: "failed", error: { status: 503, code: "trial-delivery-pending", retryable: true } });
  } finally {
    worker.stop();
  }
});

test("结果未知的超时由任务自己续跑；超过 10 分钟才报失败", async () => {
  let clock = 0;
  const h = harness("claim-lease", new AtomicConflictTimeout(), () => clock);
  await h.service.submit(input);
  const worker = h.service.startWorker();
  try {
    await h.deferredJob.promise;
    expect(await h.service.status(input.subject, "id")).not.toMatchObject({ state: "failed" });
    clock = 10 * 60_000;
    await h.service.submit(input);
    expect(await h.finished.promise).toMatchObject({ state: "failed", error: { status: 503, code: "trial-delivery-timeout", retryable: true } });
    expect(h.starts()).toBe(2);
  } finally {
    worker.stop();
  }
}, 10_000);

test("归属失效时续跑，不计入冲突", async () => {
  const lost = harness("claim-lease", new WorkspaceProvisioningOwnershipLost(new Error("fixture")));
  await lost.service.submit(input);
  const worker = lost.service.startWorker();
  await lost.deferredJob.promise;
  worker.stop();
});

test("冲突由任务自己续跑并记下次数和原文；满 10 分钟才报可重试失败并告警", async () => {
  let clock = 0;
  const alerts: OpsAlert[] = [];
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const h = harness("claim-lease", new WorkspaceProvisioningConflict(new Error("engine conflict text")), () => clock,
    async alert => { alerts.push(alert); });
  await h.service.submit(input);
  const worker = h.service.startWorker();
  try {
    await h.deferredJob.promise;
    expect(await h.service.status(input.subject, "id")).not.toMatchObject({ state: "failed" });
    expect(alerts).toEqual([]);
    clock = 10 * 60_000;
    await h.service.submit(input);
    expect(await h.finished.promise).toMatchObject({ state: "failed", error: { status: 409, code: "workspace-provisioning-conflict", retryable: true } });
    expect(warn.mock.calls.filter(([label]) => label === "[pro-trial] job hit transaction conflict").map(([, detail]) => detail)).toEqual([
      expect.objectContaining({ conflicts: 1, elapsedMs: 0, reason: "engine conflict text" }),
      expect.objectContaining({ conflicts: 2, elapsedMs: 600_000, reason: "engine conflict text" }),
    ]);
    expect(alerts).toEqual([expect.objectContaining({ key: "pro-trial-conflict:id", severity: "critical",
      detail: { slug: "trial", code: "workspace-provisioning-conflict", count: 2, elapsedMs: 600_000 } })]);
  } finally {
    worker.stop();
    warn.mockRestore();
  }
}, 10_000);

test("空闲消费者收到提交立即领取，重复通知不并发启动交付", async () => {
  const h = harness();
  const worker = h.service.startWorker();
  try {
    await Bun.sleep(10);
    await h.service.submit(input);
    await h.firstProgress.promise;
    await h.service.submit(input);
    await Bun.sleep(20);
    expect(h.starts()).toBe(1);
  } finally {
    worker.stop();
    h.delivery.resolve({ kind: "created", slug: input.slug, dbName: "ws_test", accessToken: null, expiresIn: null });
  }
}, 1500);

test("两项开通同时进入交付，第三项在释放一个槽后才能开始", async () => {
  const h = harness();
  const queue = ["a", "b", "c"];
  h.store.take = async () => {
    const id = queue.shift();
    return id ? { id, lease: id, input: { ...input, key: id } } : null;
  };
  const worker = h.service.startWorker();
  try {
    await h.firstProgress.promise;
    await Bun.sleep(20);
    expect(h.starts()).toBe(2);
    expect(queue).toEqual(["c"]);
    h.delivery.resolve({ kind: "created", slug: input.slug, dbName: "ws_test", accessToken: null, expiresIn: null });
    for (let i = 0; i < 100 && h.starts() < 3; i++) await Bun.sleep(5);
    expect(h.starts()).toBe(3);
  } finally {
    worker.stop();
  }
});

test("补池从登记到领取让行，完成后只给选库留一个有界窗口", async () => {
  let clock = 0;
  const h = harness("claim-lease", undefined, () => clock);
  const enqueue = h.store.enqueue;
  h.store.enqueue = async request => {
    expect(h.priority.busy).toBe(true);
    return enqueue(request);
  };
  await h.service.submit(input);
  clock = 1999;
  expect(h.priority.busy).toBe(true);
  clock++;
  expect(h.priority.busy).toBe(false);
  const worker = h.service.startWorker();
  try {
    await h.firstProgress.promise;
    expect(h.priority.busy).toBe(true);
    h.delivery.resolve({ kind: "created", slug: input.slug, dbName: "ws_test", accessToken: null, expiresIn: null });
    await h.finished.promise;
    await Bun.sleep(5);
    clock += 3999;
    expect(h.priority.busy).toBe(true);
    clock++;
    expect(h.priority.busy).toBe(false);
  } finally { worker.stop(); }
});

test("登记失败不留补池等待窗口", async () => {
  const h = harness();
  await expect(h.service.submit({ ...input, offerRevision: "old" })).rejects.toMatchObject({ status: 409 });
  expect(h.priority.busy).toBe(false);
});

test("交付末段同一请求等到落库，再按用户读取结果", async () => {
  const h = harness("claim-lease", undefined, undefined, undefined, { stage: "entitlements" });
  await h.service.submit(input);
  const worker = h.service.startWorker();
  try {
    await h.firstProgress.promise;
    const read = spyOn(h.store, "status");
    const pending = h.service.status(input.subject, "id");
    expect(read).not.toHaveBeenCalled();
    await expect(h.service.status("other", "id")).rejects.toMatchObject({ status: 404 });
    h.delivery.resolve({ kind: "created", slug: input.slug, dbName: "ws_test", accessToken: null, expiresIn: null });
    expect(await pending).toEqual(await h.finished.promise);
    expect(read).toHaveBeenCalledWith(input.subject, "id");
  } finally {
    worker.stop();
  }
});

test("激活未完成时短等有上限，仍可读取实际进度", async () => {
  const h = harness("claim-lease", undefined, undefined, undefined, { stage: "activation" });
  await h.service.submit(input);
  const worker = h.service.startWorker();
  try {
    await h.firstProgress.promise;
    expect(await h.service.status(input.subject, "id")).toEqual({ state: "running", progress: { stage: "activation" } });
    h.delivery.resolve({ kind: "created", slug: input.slug, dbName: "ws_test", accessToken: null, expiresIn: null });
    await h.finished.promise;
  } finally {
    worker.stop();
  }
});
