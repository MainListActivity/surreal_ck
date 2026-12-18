import { RefillPriority, refillPriority } from "./refill-priority";
import { describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { ProTrialService, type TrialClaim, type TrialStore } from "./pro-trial";
import type { CreateWorkspaceInput, CreateWorkspaceResult } from "./create-workspace";
import { createProTrialRoutes } from "../routes/pro-trial";
import { HttpError } from "../http-error";
import { handleError } from "../middleware/error";
import type { AppBindings } from "../hono-types";
import { createProTrialDelivery, planTrialContentCatalog } from "./pro-trial-delivery";
import { runTrialDeliveryStage, trialStageQuery } from "./pro-trial-delivery-stage";

const claim: TrialClaim = { id: "pro_trial_claim:test", accountId: "billing_account:test", subject: "owner", slug: "synthetic", name: "Synthetic",
  startedAt: "2026-10-01T12:00:00.000Z", endsAt: "2026-10-08T12:00:00.000Z", state: "provisioning",
  offer: { revision: "pro_trial_revision:test", productRevision: "product_plan_revision:test", resourceRevision: "quota_plan_revision:test",
    resourcePlanKey: "trial", collections: [{ key: "synthetic", label: "合成不可售" }], allowance: 10, researchRate: 2, rateRevision: 2,
    capacity: [{ label: "自建数据表", limit: 2 }], reminderHours: [24], fixture: true } };
const input = { subject: "owner", subjectToken: "local-fixture", email: "local@example.invalid", accountKey: "test", name: "Synthetic", slug: "synthetic", key: "repeat", offerRevision: claim.offer.revision };
function harness(result: CreateWorkspaceResult, acquired: { claim: TrialClaim; lease: string | null } = { claim, lease: "lease" }) {
  const calls: CreateWorkspaceInput[] = [];
  const finishes: boolean[] = [];
  const store: TrialStore = {
    reminder: async () => null, accounts: async () => [{ key: "test", name: "Synthetic" }], offer: async () => claim.offer,
    claim: async () => acquired, status: async () => null, finish: async (_claim, _lease, success) => { finishes.push(success); },
  };
  const service = new ProTrialService(store, { createWorkspace: async request => { calls.push(request); return result; } }, () => new Date("2026-10-01T12:00:00Z"));
  return { calls, finishes, service };
}
describe("trial content catalog readiness", () => {
  const input = {
    subject: "owner", workspaceDb: "ws_test", workspaceActive: true, membership: "active" as const,
    activeSubjects: ["owner"], subjectExpiresAtSeconds: 1900, nowSeconds: 1000, subjectIsContentReader: false,
    database: "platform_content", namespace: "main",
    entitlement: { revision: 1, digest: "sha256:test", resolverVersion: "test", effectiveUntilSeconds: 2000,
      collections: ["core", "other"], contentActions: ["search", "read", "cite"], aiActions: ["research"] },
  };
  const entry = (key: string, licensed = true) => ({
    publicId: `law-${key}`,
    target: { versionId: `content_version:${key}`, itemId: `content_item:${key}`, licenseId: licensed ? "source_license_revision:test" : "",
      sourceActive: true, publicationStatus: "published", collectionKeys: [key], licenseFromSeconds: licensed ? 900 : null,
      licenseUntilSeconds: null, licenseActions: licensed ? ["search", "read", "cite", "research"] : [] },
  });

  test("plans all ready collections", () => {
    const plan = planTrialContentCatalog({ publishedCollectionKeys: ["core", "other"], targets: [entry("core"), entry("other")] }, input);
    expect(plan).toMatchObject({ licenseReady: true, emptyCollectionKeys: [] });
    expect(plan.plans).toHaveLength(2);
  });

  test("allows empty collections, including a wholly empty catalog", () => {
    const partial = planTrialContentCatalog({ publishedCollectionKeys: ["core"], targets: [entry("core")] }, input);
    expect(partial).toMatchObject({ licenseReady: true, emptyCollectionKeys: ["other"] });
    expect(partial.plans).toHaveLength(1);
    expect(planTrialContentCatalog({ publishedCollectionKeys: [], targets: [] }, input))
      .toEqual({ licenseReady: true, emptyCollectionKeys: ["core", "other"], plans: [] });
  });

  test("does not classify a published collection without eligible content as empty", () => {
    const plan = planTrialContentCatalog({ publishedCollectionKeys: ["core", "other"], targets: [entry("core"), entry("other", false)] }, input);
    expect(plan).toMatchObject({ licenseReady: false, emptyCollectionKeys: [] });
    expect(plan.plans).toHaveLength(1);
  });
});

describe("explicit Pro trial service", () => {
  test("logs a static stage cause without echoing query variables or changing the public error", async () => {
    const timing = spyOn(console, "info");
    const context = { claim: claim.id, dbName: "ws_test" };
    try {
      await expect(runTrialDeliveryStage(context, "content-catalog-targets", async () => {
        throw new Error("trial-content-license-not-ready");
      })).rejects.toMatchObject({ code: "trial-delivery-content-catalog-targets-failed" });
      expect(timing).toHaveBeenCalledWith("[pro-trial] delivery stage ended", expect.objectContaining({
        outcome: "failed", cause: { name: "Error", message: "trial-content-license-not-ready" },
      }));
      const sample = "sample-bound-value";
      await expect(runTrialDeliveryStage(context, "content-catalog-targets", signal =>
        trialStageQuery({ async query(_sql, vars) { throw new TypeError(`invalid value: ${vars?.collection}`); } }, signal)
          .query("RETURN $collection;", { collection: sample }))).rejects.toMatchObject({ code: "trial-delivery-content-catalog-targets-failed" });
      expect(timing).toHaveBeenCalledWith("[pro-trial] delivery stage ended", expect.objectContaining({
        outcome: "failed", cause: { name: "TypeError", message: "[redacted]" },
      }));
      expect(JSON.stringify(timing.mock.calls)).not.toContain(sample);
    } finally {
      timing.mockRestore();
    }
  });

  test("preview is server-clocked, seven UTC days, no creation or grant", async () => {
    const h = harness({ kind: "slug-conflict" });
    expect(await h.service.preview("owner", "test")).toMatchObject({
      durationDays: 7, timezone: "UTC", endsAt: claim.endsAt, fixture: true, researchRate: 2,
      excludes: ["专业模块", "自动充值和自动转付费"],
    });
    expect(h.calls).toHaveLength(0); expect(h.finishes).toHaveLength(0);
  });
  test("creator receives pinned server context, not customer-selected product or duration", async () => {
    const h = harness({ kind: "scope-update-failed", slug: claim.slug, dbName: "ws_test" });
    expect(await h.service.start(input)).toMatchObject({ state: "active", endsAt: claim.endsAt });
    expect(h.calls[0]?.resourceSource.trial).toMatchObject({ billingAccountId: claim.accountId, startsAt: claim.startedAt, endsAt: claim.endsAt, productRevisionId: claim.offer.productRevision });
    expect(h.finishes).toEqual([true]);
  });
  test("配额定义失败后释放试用租约并提示重新开通，不自动重发", async () => {
    const code = "workspace-quota-definition-failed";
    const message = "工作区配额配置失败，请重新开通。";
    const h = harness({ kind: "provisioning_error", code, message, slug: claim.slug, dbName: "ws_test" });
    await expect(h.service.start(input)).rejects.toMatchObject({ status: 503, code, message });
    expect(h.finishes).toEqual([false]);
    expect(h.calls).toHaveLength(1);
  });
  test("failed delivery releases only execution lease; no active declaration", async () => {
    const h = harness({ kind: "provisioning_error", code: "content-not-ready", message: "synthetic", slug: claim.slug, dbName: "ws_test" });
    await expect(h.service.start(input)).rejects.toMatchObject({ status: 503 });
    expect(h.finishes).toEqual([false]);
  });
  test("already-active replay never provisions or grants again", async () => {
    const h = harness({ kind: "slug-conflict" }, { claim: { ...claim, state: "active" }, lease: null });
    expect(await h.service.start(input)).toMatchObject({ state: "active" });
    expect(h.calls).toHaveLength(0); expect(h.finishes).toHaveLength(0);
  });
  test("in-flight replay is pending, never starts another creator", async () => {
    const h = harness({ kind: "slug-conflict" }, { claim, lease: null });
    await expect(h.service.start(input)).rejects.toMatchObject({ status: 409 });
    expect(h.calls).toHaveLength(0);
  });
  test("slow delivery responds pending without releasing its lease or starting it twice", async () => {
    const priority = new RefillPriority();
    const deliver = Promise.withResolvers<CreateWorkspaceResult>();
    const finished = Promise.withResolvers<void>();
    let state: TrialClaim["state"] = "provisioning";
    let leaseHeld = false;
    let runs = 0;
    const store: TrialStore = {
      reminder: async () => null,
      accounts: async () => [], offer: async () => claim.offer, status: async () => null,
      claim: async () => {
        expect(priority.busy).toBe(true);
        if (leaseHeld || state === "active") return { claim: { ...claim, state }, lease: null };
        leaseHeld = true;
        return { claim, lease: "lease" };
      },
      finish: async (_claim, _lease, ok) => {
        if (ok) state = "active";
        leaseHeld = false;
        finished.resolve();
      },
    };
    const service = new ProTrialService(store, { createWorkspace: async () => { runs++; return deliver.promise; } }, undefined, 5);
    const app = new Hono<AppBindings>().onError(handleError);
    app.route("/", createProTrialRoutes(service, () => async (c, next) => {
      c.set("user", { subject: "owner", rawToken: "local-fixture", raw: {} });
      await next();
    }));
    const enter = spyOn(refillPriority, "enter").mockImplementation(() => priority.enter());
    try {
      const response = await app.request("/api/pro-trial/start", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountKey: input.accountKey, name: input.name, slug: input.slug, key: input.key, offerRevision: input.offerRevision }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "trial-provisioning" } });
      expect(leaseHeld).toBe(true);
      expect(priority.busy).toBe(true);
      await expect(service.start(input)).rejects.toMatchObject({ status: 409, code: "trial-provisioning" });
      expect(runs).toBe(1);
      deliver.resolve({ kind: "created", slug: claim.slug, dbName: "ws_test", accessToken: null, expiresIn: null });
      await finished.promise;
      await expect(service.start(input)).resolves.toMatchObject({ state: "active", endsAt: claim.endsAt });
      expect(priority.busy).toBe(false);
      expect(runs).toBe(1);
    } finally {
      enter.mockRestore();
    }
  });
  test("HTTP rejects injected security/plan/time authority", async () => {
    const h = harness({ kind: "scope-update-failed", slug: claim.slug, dbName: "ws_test" });
    const app = new Hono<AppBindings>();
    app.onError((e, c) => c.json({ error: e.message }, e instanceof HttpError ? e.status : 500));
    app.route("/", createProTrialRoutes(h.service, () => async (c, next) => { c.set("user", { subject: "owner", rawToken: "local-fixture", raw: {} }); await next(); }));
    for (const injection of [{ productRevision: "product_plan_revision:max" }, { durationDays: 999 }, { subject: "other" }, { resourceSource: { sourceKind: "paid" } }]) {
      const response = await app.request("/api/pro-trial/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountKey: "test", slug: "synthetic", name: "Synthetic", key: "repeat", offerRevision: claim.offer.revision, ...injection }) });
      expect(response.status).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
  });
  test("a stalled delivery stage returns pending at five seconds, then logs the stage and retains the lease", async () => {
    const finished = Promise.withResolvers<boolean>();
    const query = Promise.withResolvers<unknown>();
    const store: TrialStore = {
      reminder: async () => null,
      accounts: async () => [], offer: async () => claim.offer, status: async () => null,
      claim: async () => ({ claim, lease: "lease" }),
      finish: async (_claim, _lease, success) => { finished.resolve(success); },
    };
    const log = spyOn(console, "error");
    const timing = spyOn(console, "info");
    const delivered: string[] = [];
    const deliver = createProTrialDelivery({
      session: async () => ({
        query(sql) {
          delivered.push(sql);
          return query.promise;
        },
      }),
      stageTimeoutMs: { "refresh-subscription-driven": 6_000 },
    });
    const service = new ProTrialService(store, {
      async createWorkspace(request) {
        await deliver({ workspaceId: "workspace:test", dbName: "ws_test", subject: request.subject,
          trial: { ...request.resourceSource.trial!, endsAt: new Date(Date.now() + 60_000).toISOString() } });
        throw new Error("unexpected successful delivery");
      },
    });
    try {
      const started = performance.now();
      await expect(service.start(input)).rejects.toMatchObject({ status: 409, code: "trial-provisioning" });
      expect(performance.now() - started).toBeGreaterThanOrEqual(4_900);
      expect(log).not.toHaveBeenCalledWith("[pro-trial] delivery failed", expect.anything());
      await Bun.sleep(1_200);
      expect(await Promise.race([finished.promise, Promise.resolve("lease retained")])).toBe("lease retained");
      expect(log).toHaveBeenCalledWith("[pro-trial] delivery failed", expect.objectContaining({
        stage: "refresh-subscription-driven", code: "trial-delivery-refresh-subscription-driven-timeout",
      }));
      expect(timing).toHaveBeenCalledWith("[pro-trial] delivery stage ended", expect.objectContaining({
        stage: "refresh-subscription-driven", outcome: "timeout", elapsedMs: expect.any(Number),
      }));
      expect(delivered).toHaveLength(1);
    } finally {
      query.resolve([]);
      timing.mockRestore();
      log.mockRestore();
    }
  }, 10_000);
});
