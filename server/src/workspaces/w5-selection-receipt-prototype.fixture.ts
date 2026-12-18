import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecordId, Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { ensureSystemSchema } from "../db/system-schema";
import { createWorkspaceScopeModule } from "./workspace-scope";

// W5 隔离原型：只有本测试建立实验表，应用路由/正式迁移均没有引用它。
const local = process.env.RUN_LOCAL_SURREALDB_W5_RECEIPT_PROTOTYPE === "1";
const systemName = "_system";
const workspaceName = "ws_w5proof";
const workspace = new RecordId("workspace", "w5proof");
const slug = "w5proof";
const namespace = "w5_selection_proof";
const sessions = new Map<string, Surreal>();
let directory = "";
let endpoint = "";
let engine: ReturnType<typeof Bun.spawn> | undefined;
const binary = process.env.SURREAL_BINARY ?? "surreal";
type Role = "admin" | "participant";

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close();
      if (!address || typeof address === "string") reject(new Error("test port unavailable"));
      else resolve(address.port);
    });
  });
}

async function connect(database?: string) {
  const db = new Surreal();
  await db.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
    ...(database ? { namespace, database } : {}),
  });
  return db;
}

async function getDbSession(database: string) {
  let db = sessions.get(database);
  if (!db) {
    db = await connect(database);
    sessions.set(database, db);
  }
  return db;
}

async function startLocalW5Fixture() {
  if (!local) return;
  directory = await mkdtemp(join(tmpdir(), "w5-receipt-proof-"));
  // CI supplies its own disposable TiKV+fork process; never accept a non-loopback address.
  const fixtureUrl = process.env.W5_PROOF_USE_DISPOSABLE_TIKV === "1" ? process.env.SURREAL_PROVISIONING_TIKV_HTTP : undefined;
  if (process.env.W5_PROOF_USE_DISPOSABLE_TIKV === "1" && !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(fixtureUrl ?? "")) {
    throw new Error("requires the disposable loopback TiKV fixture");
  }
  endpoint = fixtureUrl?.replace(/^http:/, "ws:") ?? `ws://127.0.0.1:${await freePort()}`;
  if (!fixtureUrl) {
    engine = Bun.spawn([binary, "start", "--no-banner", "--log", "none", "--bind", endpoint.slice(5),
      "--user", "root", "--pass", "root", `rocksdb:${join(directory, "data")}`], { stdout: "ignore", stderr: "pipe" });
    for (let attempt = 0; attempt < 100; attempt++) {
      const probe = Bun.spawn([binary, "is-ready", "--endpoint", endpoint], { stdout: "ignore", stderr: "ignore" });
      if (await probe.exited === 0) break;
      if (attempt === 99) throw new Error("local fork not ready");
      await Bun.sleep(50);
    }
  }
  const setup = await connect();
  try {
    await setup.query(`REMOVE NAMESPACE IF EXISTS ${namespace}; DEFINE NAMESPACE ${namespace}; USE NS ${namespace};
      DEFINE DATABASE IF NOT EXISTS _system; DEFINE DATABASE IF NOT EXISTS ${workspaceName};`).collect();
  } finally {
    await setup.close();
  }
  const system = await getDbSession(systemName);
  await ensureSystemSchema(system, { namespace });
  await system.query(`
    DEFINE TABLE w5_proof_selection_receipt SCHEMALESS PERMISSIONS NONE;
    CREATE $workspace CONTENT {
      slug: $slug, db_name: $dbName, name: 'Synthetic W5 proof', status: 'active', owner_subject: 'owner-proof',
      desired_entitlement: resource_entitlement:one, applied_entitlement: resource_entitlement:one,
      desired_quota_projection: quota_policy_projection:one, applied_quota_projection: quota_policy_projection:one,
      quota_migration_state: 'native_verified'
    };
    CREATE workspace_quota_runtime:proof CONTENT {
      workspace: $workspace, sync_state: 'in_sync', service_mode: 'standard',
      quota_compliance: 'compliant', capacity_state: 'normal', ledger_state: 'ready',
      usage_trusted: true, last_native_audit_at: time::now()
    };
  `, { workspace, slug, dbName: workspaceName }).collect();
  const target = await getDbSession(workspaceName);
  await target.query(`
    DEFINE TABLE user SCHEMALESS;
    DEFINE INDEX w5_fixture_email ON user FIELDS email UNIQUE;
    DEFINE FIELD updated_at ON user TYPE datetime VALUE time::now();
    DEFINE TABLE schema_version SCHEMALESS;
    CREATE schema_version:current SET version = 105;
    CREATE user:owner CONTENT { subject: 'owner-proof', email: 'owner@example.test', kind: 'human', is_admin: true };
  `).collect();
  const v105 = (await loadTemplateScripts()).find(({ version }) => version === 105);
  if (!v105) throw new Error("migration 105 missing");
  await target.query(v105.sql).collect();
}
async function stopLocalW5Fixture() {
  await Promise.all([...sessions.values()].map(db => db.close()));
  sessions.clear();
  if (engine) {
    engine.kill();
    await engine.exited;
    engine = undefined;
  }
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = "";
}

type Input = Readonly<{
  // 测试中由夹具提供；将来只能来自每次请求独立验证后的服务端身份。
  actor: string; email: string; emailVerified: boolean;
  sourceBinding: string; sourceExpiresAtSeconds: number; proofBinding: string;
  route: "startup" | "switch"; requestedSlug: string;
  role: Role; requestId: string;
}>;
type Receipt = Readonly<{
  binding: string;
  db_name: string;
  role: Role;
  stamp: unknown;
  expires_at: unknown;
  operation_id: string;
  authority: Readonly<Record<string, unknown>>;
}>;
type Outcome = { kind: "first" | "replay"; receipt: Receipt } | { kind: "rejected" };
const deny: Outcome = { kind: "rejected" };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// This is deliberately stricter than the standalone legacy switch. No recovery of ambiguous/legacy
// duplicate index rows, role correction by side effect or degraded-quota exceptions in this prototype.
// Keep this and the writes in the same transaction, never use a browser-supplied role or SQL fragment.
const currentAuthority = `
  LET $now = time::now();
  LET $ws = SELECT id, status, db_name, slug, member_admission_revision,
    desired_entitlement, applied_entitlement, desired_quota_projection, applied_quota_projection FROM ONLY $workspace;
  LET $runtime = SELECT ledger_state, usage_trusted, last_native_audit_at
    FROM workspace_quota_runtime WHERE workspace = $workspace LIMIT 2;
  LET $fixture = SELECT expires_at FROM test_subject WHERE subject = $actor LIMIT 2;
  LET $scopeAllowed = <datetime>$sourceEnds > $now AND $ws.status = 'active' AND $ws.db_name = $dbName AND $ws.slug = $requestedSlug
    AND $ws.desired_entitlement != NONE AND $ws.desired_entitlement = $ws.applied_entitlement
    AND $ws.desired_quota_projection != NONE AND $ws.desired_quota_projection = $ws.applied_quota_projection
    AND array::len($runtime) = 1 AND $runtime[0].ledger_state = 'ready' AND $runtime[0].usage_trusted = true
    AND $runtime[0].last_native_audit_at != NONE AND $runtime[0].last_native_audit_at >= $now - 1d
    AND array::len($fixture) <= 1 AND ($fixture[0].expires_at = NONE OR $fixture[0].expires_at > $now);
  LET $memberships = SELECT id, subject, role, email FROM user_workspace_index WHERE workspace = $workspace AND db_name = $dbName
    AND disabled_at = NONE AND (subject = $actor OR (subject = NONE AND $emailVerified AND email = $email)) LIMIT 2;
  LET $index = $memberships[0];
  LET $oldBound = IF $index.subject = NONE { SELECT VALUE id FROM user_workspace_index WHERE workspace = $workspace AND subject = $actor LIMIT 1 } ELSE { [] };
  USE DB $dbName;
  LET $version = SELECT VALUE version FROM ONLY schema_version:current;
  LET $people = SELECT id, subject, email, is_admin FROM user WHERE kind = 'human'
    AND disabled_at = NONE AND (subject = $actor OR ($emailVerified AND subject = NONE AND email = $email)) LIMIT 2;
  LET $person = $people[0];
  LET $hint = SELECT VALUE revision FROM ONLY type::record('workspace_member_recheck', $actor);
  LET $bound = $index.subject = $actor AND $person.subject = $actor;
  LET $pending = $emailVerified AND $index.email = $email AND $person.email = $email
    AND $index.subject = NONE AND $person.subject = NONE AND array::len($oldBound) = 0;
  LET $authorized = IF $scopeAllowed AND $version >= 105 AND array::len($memberships) = 1 AND
    array::len($people) = 1 AND $index.role = $role AND $person.is_admin = ($role = 'admin')
    AND ($bound OR ($permitPending AND $pending)) { true } ELSE { false };
  LET $revision = IF $authorized { {
    ws: <string>$ws.id, index: <string>$index.id, user: <string>$person.id,
    role: $index.role, admission: $ws.member_admission_revision ?? 0,
    hint: IF $hint = NONE { '' } ELSE { <string>$hint },
    entitlement: <string>$ws.applied_entitlement, quota: <string>$ws.applied_quota_projection
  } } ELSE { NONE };
  USE DB _system;
`;

const matchesReceipt = `$bound AND $authorized AND $record != NONE AND $record.binding = $binding
  AND $record.expires_at > $now AND $record.authority = $revision`;

type ProofParams = {
  dbName: string; workspace: RecordId; requestedSlug: string; actor: string; role: Role;
  email: string; emailVerified: boolean; permitPending: boolean; sourceEnds: string;
  binding: string; receipt: RecordId; operationNonce: string;
};
function params(input: Input, permitPending: boolean): ProofParams {
  if (!/^[0-9a-f-]{36}$/.test(input.requestId)) throw new Error("non-fixture request id");
  return {
    dbName: workspaceName, workspace, requestedSlug: input.requestedSlug,
    actor: input.actor, role: input.role, email: input.email, emailVerified: input.emailVerified,
    permitPending, sourceEnds: new Date(input.sourceExpiresAtSeconds * 1000).toISOString(),
    // 同一请求 ID 在不同会话/用户/目标/路由用不了；内部记录不存原始 JWT、邮箱或 proof。
    binding: digest(["w5-test-v1", input.actor, input.sourceBinding, input.proofBinding, input.route, input.requestedSlug, input.role]),
    receipt: new RecordId("w5_proof_selection_receipt", digest(["w5-test-key-v1", input.requestId])),
    operationNonce: randomUUID(),
  };
}

function outcome(rows: unknown[]) {
  const row = rows.find((r): r is Outcome => typeof r === "object" && r !== null && "kind" in r);
  if (!row) throw new Error("prototype transaction has no outcome");
  return row;
}

function switchProof() {
  return createWorkspaceScopeModule({ getDbSession, namespace });
}

async function appProof(input: Input, permitPending: boolean) {
  const args = { subject: input.actor, dbName: workspaceName, workspaceSlug: input.requestedSlug };
  const scope = switchProof();
  const member = await scope.resolveStartupChoice(args);
  if (member.kind === "active") return member.scope.ac === input.role;
  return permitPending && await scope.inspectPendingInvite?.({ ...args, email: input.email, emailVerified: input.emailVerified }) === "pending";
}

async function readReplay(db: Surreal, input: Input): Promise<Outcome> {
  if (!await appProof(input, false)) return deny;
  return outcome(await db.query(`
    BEGIN TRANSACTION;
    ${currentAuthority}
    LET $record = SELECT * FROM ONLY $receipt;
    RETURN IF ${matchesReceipt} { { kind: 'replay', receipt: $record } } ELSE { { kind: 'rejected' } };
    COMMIT TRANSACTION;
  `, params(input, false)).collect());
}

async function prepare(db: Surreal, input: Input, failBeforeCommit = false): Promise<Outcome> {
  if (!await appProof(input, true)) return deny;
  return outcome(await db.query(`
    BEGIN TRANSACTION;
    ${currentAuthority}
    LET $operation = string::concat(<string>time::millis($now), '.', $operationNonce);
    LET $row = IF $authorized {
      INSERT INTO w5_proof_selection_receipt {
        id: $receipt, binding: $binding, db_name: $dbName, role: $role, stamp: $now,
        expires_at: IF <datetime>$sourceEnds < $now + 60s { <datetime>$sourceEnds } ELSE { $now + 60s },
        operation_id: $operation, authority: $revision
      } ON DUPLICATE KEY UPDATE operation_id = operation_id RETURN AFTER
    } ELSE { [] };
    LET $record = $row[0];
    LET $canWrite = IF $record.operation_id = $operation { true } ELSE { false };
    USE DB $dbName;
    IF $canWrite AND $pending { UPDATE $person.id SET subject = $actor RETURN NONE; };
    USE DB _system;
    IF $canWrite {
      UPDATE $index.id SET subject = $actor, last_selected_at = $now RETURN NONE;
      ${failBeforeCommit ? "THROW 'local proof: before commit';" : ""}
    };
    RETURN IF $canWrite { { kind: 'first', receipt: $record } }
      ELSE IF ${matchesReceipt} { { kind: 'replay', receipt: $record } } ELSE { { kind: 'rejected' } };
    COMMIT TRANSACTION;
  `, params(input, true)).collect());
}

async function fixture(label: string, opts: { role?: Role; bound?: boolean } = {}): Promise<Input> {
  const actor = `actor-${label}`;
  const email = `${label}@example.test`;
  const role = opts.role ?? "participant";
  const subject = opts.bound ? actor : undefined;
  const person = new RecordId("user", label);
  await (await getDbSession(systemName)).query(`
    INSERT INTO user_workspace_index {
      subject: $subject, email: $email, workspace: $workspace, db_name: $dbName, role: $role
    }; `, { subject, email, workspace, dbName: workspaceName, role }).collect();
  await (await getDbSession(workspaceName)).query(`
    CREATE $person CONTENT { email: $email, subject: $subject, kind: 'human', is_admin: $admin };
  `, { person, subject, email, admin: role === "admin" }).collect();
  return {
    actor, email, role, emailVerified: true, route: "startup", requestedSlug: slug,
    requestId: randomUUID(), sourceBinding: digest(["source", label]),
    sourceExpiresAtSeconds: Math.floor(Date.now() / 1000) + 120, proofBinding: digest(["proof", label]),
  };
}

async function state(input: Input) {
  const { receipt, email } = params(input, true);
  const system = await getDbSession(systemName);
  const [indexes, receipts] = await system.query<[{ subject?: string; last_selected_at?: unknown }[], Receipt[]]>(`
    SELECT subject, last_selected_at FROM user_workspace_index WHERE workspace = $workspace AND email = $email;
    SELECT * FROM $receipt;
  `, { workspace, email, receipt }).collect();
  const target = await getDbSession(workspaceName);
  const [people] = await target.query<[{ subject?: string }[]]>("SELECT subject FROM user WHERE email = $email;", { email }).collect();
  return { indexes, people, receipts };
}

export { appProof, connect, deny, digest, fixture, getDbSession, local, namespace, params, prepare, readReplay, slug, startLocalW5Fixture, state, stopLocalW5Fixture, systemName, workspaceName };
export type { Input };
