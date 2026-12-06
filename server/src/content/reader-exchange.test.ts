import { describe, expect, test } from "bun:test";
import { exchangeContentReader, planContentReaderExchange, type ContentReaderEntitlement, type ContentReaderTarget } from "./reader-exchange";
import { fetchContentReaderCatalogTargets, fetchContentReaderTarget } from "./reader-projection";

const NOW = 1_780_000_000;

const entitlement: ContentReaderEntitlement = {
  revision: 4,
  digest: "sha256:abc",
  resolverVersion: "product-entitlement-v1",
  effectiveUntilSeconds: null,
  collections: ["core"],
  contentActions: ["browse", "read"],
  aiActions: [],
};

const content: ContentReaderTarget = {
  versionId: "content_version:v",
  itemId: "content_item:i",
  licenseId: "source_license_revision:l",
  sourceActive: true,
  publicationStatus: "published",
  collectionKeys: ["core"],
  licenseFromSeconds: NOW - 10,
  licenseUntilSeconds: null,
  licenseActions: ["browse", "read", "cite"],
};

const base = {
  subject: "human",
  workspaceDb: "ws_alpha",
  workspaceActive: true,
  membership: "active" as const,
  activeSubjects: ["human", "admin"],
  subjectExpiresAtSeconds: NOW + 5_000,
  nowSeconds: NOW,
  subjectIsContentReader: false,
  database: "platform_content",
  namespace: "main",
  entitlement,
  content,
};

describe("content reader exchange plan", () => {
  test("batching a sparse catalog preserves ordered search and trial plans with one target query", async () => {
    const collections = new Map([
      [2, ["core", "premium"]], [4, ["premium"]], [6, ["core"]], [7, ["core"]], [1799, ["core"]],
    ]);
    const catalog = Array.from({ length: 1828 }, (_, index) => {
      const actions = index === 6 ? ["browse", "search"] : ["browse", "search", "read", "cite", "research"];
      const license = { id: "source_license_revision:l", allowed_actions: actions,
        effective_from: new Date(1000 * (NOW - 100)).toISOString(),
        effective_until: new Date(1000 * (NOW + (index === 7 ? -1 : 600))).toISOString() };
      return { public_id: `law-${index}`, version: `content_version:v${index}`, item: `content_item:i${index}`,
        publication_status: "published", source_status: "active", collections: collections.get(index) ?? [],
        latest_license: license };
    });
    const targetsById = new Map(catalog.map(row => [row.public_id, row]));
    let oldQueries = 0;
    const oldDb = { async query(_sql: string, vars?: Record<string, unknown>) {
      oldQueries++;
      const row = targetsById.get(String(vars?.pid))!;
      return [undefined, { ...row, license: row.latest_license.id, license_actions: row.latest_license.allowed_actions,
        license_from: row.latest_license.effective_from, license_until: row.latest_license.effective_until }];
    } };
    let batchQueries = 0;
    const batchDb = { async query(_sql: string, vars?: Record<string, unknown>) {
      batchQueries++;
      const authorized = vars?.collections as string[];
      return [undefined, { published_collections: authorized,
        targets: catalog.filter(row => row.collections.some(key => authorized.includes(key))) }];
    } };
    const plan = (publicId: string, target: ContentReaderTarget | null) => planContentReaderExchange({
      ...base, entitlement: { ...entitlement, contentActions: ["browse", "search", "read", "cite"], aiActions: ["research"] },
      body: { contentPublicId: publicId }, content: target,
    });
    const old = [];
    for (const row of catalog) old.push(plan(row.public_id, await fetchContentReaderTarget(oldDb, row.public_id)));
    const { targets } = await fetchContentReaderCatalogTargets(batchDb, entitlement.collections);
    const batched = targets.map(({ publicId, target }) => plan(publicId, target));
    const searchPlans = (results: typeof old) => results.flatMap(result =>
      result.ok && result.plan.write.gateActions.includes("search") ? [result.plan] : []);
    const trialPlans = (results: typeof old) => searchPlans(results).filter(({ write }) =>
      ["read", "cite"].every(action => write.gateActions.includes(action)) && write.gateAiActions.includes("research"));

    expect(old[0]).toEqual({ ok: false, error: "collection_denied" });
    expect(searchPlans(batched)).toEqual(searchPlans(old));
    expect(trialPlans(batched)).toEqual(trialPlans(old));
    expect(searchPlans(batched).map(({ write }) => write.versionId)).toEqual(["content_version:v2", "content_version:v6", "content_version:v1799"]);
    expect(trialPlans(batched).map(({ write }) => write.versionId)).toEqual(["content_version:v2", "content_version:v1799"]);
    expect(oldQueries).toBe(1828);
    expect(batchQueries).toBe(1);
  });

  test("caps the lease at 900 seconds and keeps every active subject", () => {
    const planned = planContentReaderExchange({ ...base, body: { contentPublicId: "law-1" } });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.leaseEndSeconds).toBe(NOW + 900);
    expect(planned.plan.idp).toEqual({
      workspaceId: "ws_alpha",
      entitlementRevision: "4",
      leaseEndSeconds: NOW + 900,
      database: "platform_content",
    });
    expect(planned.plan.write.allowedSubjects).toEqual(["human", "admin"]);
    expect(planned.plan.success.digest).toBe("sha256:abc");
  });

  test("rejects caller-supplied authority, removed members, and publish-only licenses", () => {
    expect(planContentReaderExchange({ ...base, body: { contentPublicId: "law-1", entitlementRevision: "9" } }).ok).toBe(false);
    expect(planContentReaderExchange({ ...base, membership: "removed", body: { contentPublicId: "law-1" } })).toEqual({ ok: false, error: "member_removed" });
    expect(planContentReaderExchange({
      ...base,
      body: { contentPublicId: "law-1" },
      content: { ...content, licenseActions: ["publish"] },
    })).toEqual({ ok: false, error: "action_denied" });
    expect(planContentReaderExchange({
      ...base,
      body: { contentPublicId: "law-1" },
      content: { ...content, publicationStatus: "withdrawn" },
    })).toEqual({ ok: false, error: "content_withdrawn" });
  });
});

describe("content reader exchange plan export/ai intersections", () => {
  test("read+export entitlement with export+research license still issues", () => {
    const planned = planContentReaderExchange({
      ...base,
      body: { contentPublicId: "law-1" },
      entitlement: { ...entitlement, contentActions: ["read", "export"], aiActions: [] },
      content: { ...content, licenseActions: ["export", "research"] },
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.write.gateActions).toEqual(["export"]);
    expect(planned.plan.write.gateAiActions).toEqual([]);
    expect(planned.plan.write.actions ?? planned.plan.write.gateActions).toEqual(["export"]);
  });

  test("export-only entitlement and export-only license issues", () => {
    const planned = planContentReaderExchange({
      ...base,
      body: { contentPublicId: "law-1" },
      entitlement: { ...entitlement, contentActions: ["export"], aiActions: [] },
      content: { ...content, licenseActions: ["export"] },
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.write.gateActions).toEqual(["export"]);
    expect(planned.plan.write.gateAiActions).toEqual([]);
  });

  test("research-only entitlement and research-only license issues with ai gate actions", () => {
    const planned = planContentReaderExchange({
      ...base,
      body: { contentPublicId: "law-1" },
      entitlement: { ...entitlement, contentActions: [], aiActions: ["research"] },
      content: { ...content, licenseActions: ["research"] },
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.write.gateActions).toEqual([]);
    expect(planned.plan.write.gateAiActions).toEqual(["research"]);
  });

  test("empty intersection is still denied", () => {
    expect(planContentReaderExchange({
      ...base,
      body: { contentPublicId: "law-1" },
      content: { ...content, licenseActions: ["publish"] },
    })).toEqual({ ok: false, error: "action_denied" });
  });
});

describe("content reader exchange execution", () => {
  test("writes the projection only after the IdP accepts, and does not treat 900 as unbounded", async () => {
    const writes: unknown[] = [];
    const result = await exchangeContentReader({
      ...base,
      body: { contentPublicId: "law-1" },
      subjectToken: "workspace-token",
      exchangeIdp: async () => ({ accessToken: "content-token", expiresInSeconds: 120 }),
      writeProjection: async (write) => { writes.push(write); },
    });
    expect(result).toMatchObject({ tokenType: "Bearer", expiresInSeconds: 120, contentPublicId: "law-1" });
    expect(writes).toHaveLength(1);
    const rejected = await exchangeContentReader({
      ...base,
      body: { contentPublicId: "law-1" },
      subjectToken: "workspace-token",
      exchangeIdp: async () => ({ error: "invalid_scope" }),
      writeProjection: async () => { throw new Error("must not write"); },
    });
    expect(rejected).toEqual({ ok: false, error: "idp_rejected", idpError: "invalid_scope" });
  });
});
