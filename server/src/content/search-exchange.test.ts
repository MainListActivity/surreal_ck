import { describe, expect, test } from "bun:test";
import { createContentSearchExchangeHandler } from "./search-exchange";
import type { SurrealProductEntitlementStore } from "../product-entitlement/store";

type Snapshot = NonNullable<Awaited<ReturnType<SurrealProductEntitlementStore["contentSnapshot"]>>>;
const caller = { subject: "fixture", raw: { db: "ws_fixture", exp: Math.floor(Date.now() / 1000) + 600 }, rawToken: "local-only" };
const snapshot = {
  revision: 1, generation: "123e4567-e89b-12d3-a456-426614174001", digest: "sha256:fixture",
  resolverVersion: "fixture", effectiveUntil: null, collections: [{ key: "synthetic", label: "Synthetic" }],
  actions: ["browse", "search", "read"], aiActions: ["research"],
} as Snapshot;
const refused = () => { throw new Error("synthetic exception contains private field"); };
const empty = [{ published_collections: [], targets: [] }];

function fixture(settings: {
  snapshot?: Snapshot | null; member?: boolean; catalog?: unknown; fail?: "session" | "member" | "entitlement" | "catalog";
} = {}) {
  return createContentSearchExchangeHandler({
    rootSession: async (db) => ({ query: async () => {
      if (settings.fail === "member") refused();
      return [settings.member === false ? [] : db === "_system"
        ? [{ subject: caller.subject, workspace: { id: "workspace:fixture", status: "active" } }]
        : [{ id: "user:fixture" }]];
    } }),
    contentSession: async () => {
      if (settings.fail === "session") refused();
      return { query: async () => settings.fail === "catalog" ? refused() : settings.catalog ?? empty } as never;
    },
    rolloutGates: async () => "enabled",
    entitlementStore: { contentSnapshot: async () => {
      if (settings.fail === "entitlement") refused();
      return settings.snapshot === undefined ? snapshot : settings.snapshot;
    } },
    idp: { async exchangeContentReaderScope(): Promise<never> { throw new Error("Unexpected IdP call"); } },
  });
}

describe("platform content search exchange diagnostics", () => {
  test("unchanged outcomes: content empty, no snapshot, no member, denied search", async () => {
    expect(await fixture()(caller, {})).toEqual({ status: "empty" });
    expect(await fixture({ snapshot: null })(caller, {})).toEqual({ ok: false, error: "entitlement_absent" });
    expect(await fixture({ member: false })(caller, {})).toEqual({ ok: false, error: "not_member" });
    expect(await fixture({ snapshot: { ...snapshot, actions: ["browse"] } })(caller, {})).toEqual({ ok: false, error: "action_denied" });
  });

  test.each([
    ["session", "exchange_sessions_failed"], ["member", "membership_lookup_failed"],
    ["entitlement", "entitlement_lookup_failed"], ["catalog", "catalog_lookup_failed"],
  ] as const)("thrown %s preserves public 503 and exposes only known failure reason internally", async (fail, reason) => {
    try {
      await fixture({ fail })(caller, {});
      throw new Error("expected the fixture to fail");
    } catch (error) {
      expect(error).toMatchObject({ status: 503, code: "content-search-unavailable", reason });
      expect(String(error)).not.toContain("synthetic exception contains private field");
    }
  });
});
