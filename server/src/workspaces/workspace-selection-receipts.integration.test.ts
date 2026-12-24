import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { SessionUser } from "@surreal-ck/shared";
import { RecordId } from "surrealdb";
import { connect, fixture, getDbSession, local, namespace, slug, systemName, workspaceName } from "./w5-selection-receipt-prototype.fixture";
import { startLocalW5Fixture, stopLocalW5Fixture } from "./w5-selection-receipt-prototype.fixture";
import { env, overrideEnv } from "../env";
import { createWorkspaceScopeModule } from "./workspace-scope";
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
  test("the same paid administrator can log in, switch, renew and recover a current Viewer receipt after expiry", async () => {
    const previous = { EXPIRED_WORKSPACE_VIEWER: env.EXPIRED_WORKSPACE_VIEWER, EXPIRED_WORKSPACE_VIEWER_SLUGS: env.EXPIRED_WORKSPACE_VIEWER_SLUGS, DEPLOYMENT_MODE: env.DEPLOYMENT_MODE };
    const user = signLike(await fixture("viewer-compat-admin", { role: "admin", bound: true }));
    const system = await getDbSession(systemName);
    const module = createWorkspaceScopeModule({ namespace, getDbSession });
    const workspace = new RecordId("workspace", "w5proof");
    const select = () => module.switchWorkspace({ subject: user.subject, workspaceSlug: slug });
    const renew = () => module.resolveRenewalScope({ subject: user.subject, dbName: workspaceName });
    const login = () => module.getDefaultScope({ subject: user.subject });
    const readProof = (operation: string) => receipts().proof(evidence(user, operation, "admin"));
    const paid = () => system.query("UPDATE quota_subscription_item:viewer_fixture SET effective_until=time::now()+1h;").collect();
    try {
      await system.query(`CREATE billing_account:viewer_fixture SET account_key='viewer-fixture', name='Fixture', kind='team', status='active';
        CREATE quota_subscription:viewer_fixture SET billing_account=billing_account:viewer_fixture, source='contract', status='active',
          revision=1, correlation_id='fixture';
        CREATE quota_subscription_item:viewer_fixture SET workspace=$workspace, subscription=quota_subscription:viewer_fixture,
          status='active', plan_revision=quota_plan_revision:max_v4, product_plan_revision=product_plan_revision:hosted_team_v1,
          effective_from=time::now()-3d, effective_until=time::now()+1h, revision=1, correlation_id='fixture';
        CREATE resource_entitlement:one SET workspace=$workspace, revision=1, source_type='contract',
          plan_revision=quota_plan_revision:max_v4,service_mode='standard',rules=[],
          source_digest='fixture',effective_at=time::now(),correlation_id='fixture';`, {workspace}).collect();
      overrideEnv({ DEPLOYMENT_MODE: "saas", EXPIRED_WORKSPACE_VIEWER: "off", EXPIRED_WORKSPACE_VIEWER_SLUGS: slug });
      const normal = { db: workspaceName, ac: "admin" };
      expect(await login()).toMatchObject({ kind: "scope", scope: normal });
      expect(await renew()).toEqual({ kind: "active", scope: normal });
      expect(await select()).toEqual({ kind: "switched", scope: normal });
      const before = await receipts().prepare(user, "switch", request());
      if (before.kind !== "first") throw Error("missing receipt");
      expect(await readProof(before.receipt.operation_id)).toEqual(expect.any(String));

      overrideEnv({ EXPIRED_WORKSPACE_VIEWER: "on", EXPIRED_WORKSPACE_VIEWER_SLUGS: "other-slug" });
      expect(await renew()).toEqual({ kind: "active", scope: normal });
      overrideEnv({ EXPIRED_WORKSPACE_VIEWER_SLUGS: slug });
      expect(await renew()).toEqual({ kind: "active", scope: { ...normal, viewerPolicy: true } });
      await system.query("UPDATE quota_subscription_item:viewer_fixture SET effective_until=time::now()-5s;").collect();
      const expected = { ...normal, workspaceReadOnly: true, viewerPolicy: true };
      expect(await login()).toMatchObject({ kind: "scope", scope: expected });
      expect(await select()).toEqual({ kind: "switched", scope: expected });
      expect(await renew()).toEqual({ kind: "active", scope: expected });
      expect(await readProof(before.receipt.operation_id)).toBeNull();

      // Independent tabs each request a fresh current database role.
      const formerOwner = { ...user, raw: { ...user.raw, db: workspaceName, ns: namespace, ac: "admin", RL: ["Owner"] } };
      const firstTab = await receipts().prepare(formerOwner, "startup", request());
      const secondTab = await receipts().prepare(formerOwner, "startup", request());
      for (const tab of [firstTab, secondTab]) {
        if (tab.kind !== "first") throw Error("missing Viewer receipt");
        expect(tab.receipt.ticket_required).toBeTrue();
        expect(await readProof(tab.receipt.operation_id)).toMatchObject({ workspaceReadOnly: true });
      }
      await system.query("UPDATE workspace_quota_runtime SET usage_trusted=false WHERE workspace=$workspace;", {workspace}).collect();
      expect(await renew()).toEqual({ kind: "forbidden" });
      expect(await readProof(firstTab.kind === "first" ? firstTab.receipt.operation_id : "")).toBeNull();
      await system.query("UPDATE workspace_quota_runtime SET usage_trusted=true,service_mode='retention' WHERE workspace=$workspace;", {workspace}).collect();
      await system.query(`CREATE resource_entitlement:viewer_retention SET workspace=$workspace, revision=2, source_type='retention',
        plan_revision=quota_plan_revision:max_v4,service_mode='retention',rules=[],
        source_digest='fixture',effective_at=time::now(),correlation_id='fixture';
        UPDATE $workspace SET desired_entitlement=resource_entitlement:viewer_retention, applied_entitlement=resource_entitlement:viewer_retention;`, {workspace}).collect();
      const admin = { subject: user.subject, dbName: workspaceName, workspaceSlug: slug };
      expect(await module.hasCurrentAdminScope(admin)).toBeFalse();
      expect(await module.hasCurrentAdminScope({ ...admin, allowReadOnly: true })).toBeTrue();
      await paid();
      expect(await renew()).toEqual({ kind: "forbidden" });
      await system.query("UPDATE workspace_quota_runtime SET service_mode='standard' WHERE workspace=$workspace;", {workspace}).collect();
      expect(await renew()).toEqual({ kind: "forbidden" });
      await system.query(`CREATE resource_entitlement:viewer_resumed SET workspace=$workspace, revision=3, source_type='contract',
        plan_revision=quota_plan_revision:max_v4,service_mode='standard',rules=[],
        source_digest='fixture',effective_at=time::now(),correlation_id='fixture';
        UPDATE $workspace SET desired_entitlement=resource_entitlement:viewer_resumed, applied_entitlement=resource_entitlement:viewer_resumed;`, {workspace}).collect();
      expect(await renew()).toEqual({ kind: "active", scope: { ...normal, viewerPolicy: true } });
      const viewerTab = { ...formerOwner, raw: { ...formerOwner.raw, RL: ["Viewer"] } };
      const resumed = await receipts().prepare(viewerTab, "startup", request());
      if (resumed.kind !== "first") throw Error("missing resumed receipt");
      expect(resumed.receipt.ticket_required).toBeTrue();
      expect(await readProof(resumed.receipt.operation_id)).toEqual(expect.any(String));
      // The natural seven-day trial uses the same authoritative state.
      await system.query(`UPDATE quota_subscription:viewer_fixture SET source='manual',status='trialing',
          trial_start=time::now()-7d,trial_end=time::now()+1h;
        UPDATE quota_subscription_item:viewer_fixture SET product_plan_revision=NONE,effective_until=time::now()+1h;`).collect();
      expect(await renew()).toEqual({ kind: "active", scope: { ...normal, viewerPolicy: true } });
      await system.query("UPDATE quota_subscription:viewer_fixture SET trial_end=time::now()-5s;").collect();
      expect(await renew()).toEqual({ kind: "active", scope: expected });
    } finally {
      overrideEnv(previous);
      await system.query(`DELETE quota_subscription_item:viewer_fixture;
        DELETE quota_subscription:viewer_fixture; DELETE billing_account:viewer_fixture;
        UPDATE $workspace SET desired_entitlement=resource_entitlement:one,applied_entitlement=resource_entitlement:one;
        UPDATE workspace_quota_runtime SET usage_trusted=true,service_mode='standard' WHERE workspace=$workspace;`, {workspace}).collect();
    }
  }, 30_000);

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
