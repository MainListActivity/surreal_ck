import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { SessionUser } from "@surreal-ck/shared";
import { RecordId } from "surrealdb";
import { connect, fixture, getDbSession, local, namespace, slug, systemName, workspaceName } from "./w5-selection-receipt-prototype.fixture";
import { startLocalW5Fixture, stopLocalW5Fixture } from "./w5-selection-receipt-prototype.fixture";
import { createWorkspaceSelectionReceipts } from "./workspace-selection-receipts";

beforeAll(startLocalW5Fixture, 30_000);
afterAll(stopLocalW5Fixture);

const receipts = (overrides?: (name: string) => ReturnType<typeof getDbSession>) => createWorkspaceSelectionReceipts({
  namespace, getDatabase: overrides ?? getDbSession,
});
const request = (requestId = randomUUID()) => ({ workspaceSlug: slug, requestId, proof: "C".repeat(43) });
const signLike = (input: Awaited<ReturnType<typeof fixture>>, verified = true): SessionUser => ({
  subject: input.actor, email: input.email, rawToken: input.sourceBinding,
  raw: { exp: input.sourceExpiresAtSeconds, iss: "https://auth.example.test/t/ck", email_verified: verified },
});
async function state(email: string) {
  const system = await getDbSession(systemName);
  const target = await getDbSession(workspaceName);
  const [index] = await system.query<[{ subject?: string; last_selected_at?: unknown; role: string }[][]]>(
    "SELECT subject, last_selected_at, role FROM user_workspace_index WHERE email = $email", { email },
  ).collect();
  const [local] = await target.query<[{ subject?: string }[][]]>("SELECT subject FROM user WHERE email = $email", { email }).collect();
  return { index, local };
}
const evidence = (user: SessionUser, operationId: string, role: "admin" | "participant" = "participant") => ({
  operationId, subject: user.subject, database: workspaceName, role,
  sourceDigest: createHash("sha256").update(user.rawToken).digest("base64url"),
});

describe.skipIf(!local)("W5 production driver on a disposable real fork", () => {
  test("negotiation against a removed workspace never recreates its database", async () => {
    const input = signLike(await fixture("live-driver-stale-database", { bound: true }));
    const [ns] = await (await getDbSession(systemName)).query<{ databases: Record<string, unknown> }[]>("INFO FOR NS").collect();
    const missingDb = "ws_deadproof";
    expect(ns.databases[missingDb]).toBeUndefined();
    const workspace = new RecordId("workspace", "w5-stale-owner");
    const system = await getDbSession(systemName);
    await system.query(`
      CREATE $workspace CONTENT {
        slug: 'w5-stale-test', name: 'Synthetic only', status: 'active', db_name: $missingDb, owner_subject: 'owner-proof',
        desired_entitlement: resource_entitlement:one, applied_entitlement: resource_entitlement:one,
        desired_quota_projection: quota_policy_projection:one, applied_quota_projection: quota_policy_projection:one,
        quota_migration_state: 'native_verified'
      };
      CREATE workspace_quota_runtime:stale CONTENT {
        workspace: $workspace, sync_state:'in_sync', service_mode:'standard', quota_compliance:'compliant',
        capacity_state:'normal', ledger_state:'ready', usage_trusted:true, last_native_audit_at:time::now()
      };
      INSERT INTO user_workspace_index { subject: $subject, email: $email, role:'participant', workspace:$workspace, db_name:$missingDb };
    `, { workspace, missingDb, subject: input.subject, email: input.email }).collect();
    expect(await receipts().eligible(input, "startup", "w5-stale-test")).toBeFalse();
    const result = await receipts().prepare(input, "switch", { ...request(), workspaceSlug: "w5-stale-test" });
    expect(["unsupported", "rejected", "uncertain"]).toContain(result.kind);
    const [after] = await system.query<{ databases: Record<string, unknown> }[]>("INFO FOR NS").collect();
    expect(after.databases[missingDb]).toBeUndefined();
  }, 15_000);

  test("atomic first invite bind + selection timestamp; same ID from another process has same Origin reply", async () => {
    const user = signLike(await fixture("live-driver-first"));
    const nonce = request();
    expect(await state(user.email!)).toEqual({ index: [{ role: "participant" }], local: [{}] });
    expect(await receipts().eligible(user, "startup", slug)).toBeTrue();
    const first = await receipts().prepare(user, "startup", nonce);
    expect(first.kind).toBe("first");
    if (first.kind !== "first") throw new Error("no local committed receipt");
    expect(first.receipt.ticket_required).toBeTrue();
    expect(first.receipt.name).toBe("Synthetic W5 proof");
    const after = await state(user.email!);
    expect(after.index[0]).toMatchObject({ subject: user.subject, role: "participant" });
    expect(after.index[0]?.last_selected_at).toBeDefined();
    expect(after.local).toEqual([{ subject: user.subject }]);
    const otherRoot = await connect(systemName);
    try {
      const second = await createWorkspaceSelectionReceipts({ namespace, getDatabase: async () => otherRoot })
        .prepare(user, "startup", nonce);
      expect(second).toEqual({ kind: "replay", receipt: first.receipt });
    } finally { await otherRoot.close(); }
    expect(await state(user.email!)).toEqual(after);
    const input = evidence(user, first.receipt.operation_id);
    expect(await receipts().proof(input)).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    expect(await receipts().current(user, first.receipt)).toBeTrue();
    expect(await receipts().proof({ ...input, subject: "not-this-user" })).toBeNull();
    expect(await receipts().proof({ ...input, role: "admin" })).toBeNull();
    expect((await receipts().prepare(user, "switch", nonce)).kind).toBe("rejected");
    expect((await receipts().prepare(user, "startup", { ...nonce, proof: "D".repeat(43) })).kind).toBe("rejected");
  }, 20_000);

  test("two connections claim one ID; no supplementary write on unknown COMMIT reply", async () => {
    const user = signLike(await fixture("live-driver-concurrent"));
    const nonce = request();
    const a = await connect(systemName);
    const b = await connect(systemName);
    const left = createWorkspaceSelectionReceipts({ namespace, getDatabase: async () => a });
    const right = createWorkspaceSelectionReceipts({ namespace, getDatabase: async () => b });
    try {
      const out = await Promise.all([left.prepare(user, "switch", nonce), right.prepare(user, "switch", nonce)]);
      expect(out.filter(x => x.kind === "first")).toHaveLength(1);
      const first = out.find(x => x.kind === "first")!;
      if (first.kind !== "first") throw new Error("no atomic winner");
      // A loser can prove the existing commit, or must fail closed while the
      // winner is still in-flight. It cannot sign, bind or select by itself.
      expect(out.every(x => x.kind === "first" || x.kind === "replay" || x.kind === "uncertain")).toBeTrue();
      const already = await state(user.email!);
      const lost = createWorkspaceSelectionReceipts({ namespace, getDatabase: async () => ({
        async query(sql, params) {
          const value = await a.query(sql, params).collect();
          if (sql.includes("INSERT INTO workspace_selection_receipt")) throw new Error("synthetic lost COMMIT reply");
          return value;
        },
      }) });
      expect(await lost.prepare(user, "switch", nonce)).toEqual({ kind: "replay", receipt: first.receipt });
      expect(await state(user.email!)).toEqual(already);
    } finally { await a.close(); await b.close(); }
  }, 20_000);

  test("unverified invite, role downgrade, removal/rejoin, other user and expired receipt all fail closed", async () => {
    const user = signLike(await fixture("live-driver-admin", { role: "admin", bound: true }));
    const unverified = signLike(await fixture("live-driver-unverified"), false);
    const outsider = signLike(await fixture("live-driver-other", { bound: true }));
    const q = request();
    expect(await receipts().eligible(unverified, "switch", slug)).toBeFalse();
    expect((await receipts().prepare(unverified, "switch", request())).kind).toBe("unsupported");
    const result = await receipts().prepare(user, "switch", q);
    expect(result.kind).toBe("first");
    if (result.kind !== "first") throw new Error("no local committed receipt");
    expect((await receipts().prepare(outsider, "switch", q)).kind).toBe("rejected");
    const system = await getDbSession(systemName);
    const target = await getDbSession(workspaceName);
    const p = evidence(user, result.receipt.operation_id, "admin");
    await system.query("UPDATE user_workspace_index SET role = 'participant' WHERE subject = $subject", { subject: user.subject }).collect();
    await target.query("UPDATE user SET is_admin = false WHERE subject = $subject", { subject: user.subject }).collect();
    expect(await receipts().proof(p)).toBeNull();
    expect((await receipts().prepare(user, "switch", q)).kind).toBe("rejected");
    await system.query("UPDATE user_workspace_index SET disabled_at = time::now() WHERE subject = $subject", { subject: user.subject }).collect();
    await target.query("UPDATE user SET disabled_at = time::now() WHERE subject = $subject", { subject: user.subject }).collect();
    expect(await receipts().proof(p)).toBeNull();
    await system.query("UPDATE user_workspace_index SET disabled_at = NONE, role = 'admin' WHERE subject = $subject", { subject: user.subject }).collect();
    await target.query("UPDATE user SET disabled_at = NONE, is_admin = true WHERE subject = $subject", { subject: user.subject }).collect();
    expect((await receipts().prepare(user, "switch", q)).kind).toBe("rejected");
    expect(await receipts().proof(p)).toBeNull();
    const fresh = await receipts().prepare(user, "switch", request());
    if (fresh.kind !== "first") throw new Error("rejoined member could not start a different operation");
    await system.query("UPDATE workspace_selection_receipt SET expires_at = time::now() - 1s WHERE operation_id = $op", { op: fresh.receipt.operation_id }).collect();
    expect(await receipts().proof(evidence(user, fresh.receipt.operation_id, "admin"))).toBeNull();
  }, 20_000);
});
