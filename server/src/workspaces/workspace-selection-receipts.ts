import { createHash, randomUUID } from "node:crypto";
import { RecordId } from "surrealdb";
import { z } from "zod";
import type { SessionUser } from "@surreal-ck/shared";
import { env } from "../env";
import { withRootDatabaseSessions } from "../db/root-connection";
import { viewerPolicyEnabled, workspaceViewerDecisionSql } from "./workspace-ticket-role";
import { isWorkspaceScopeTarget } from "./workspace-scope-target";

const route = z.enum(["startup", "switch"]);
const role = z.enum(["admin", "participant"]);
const canonicalSlug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const idpOperation = /^[1-9]\d{12}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const stableDigest = (shape: unknown) => createHash("sha256").update(JSON.stringify(shape)).digest("base64url");

export const selectionReceiptTarget = z.strictObject({
  workspaceSlug: canonicalSlug,
  requestId: uuid,
  proof: z.string().regex(/^[a-zA-Z0-9_-]{43}$/u),
});
export type SelectionReceiptTarget = z.infer<typeof selectionReceiptTarget>;

const sight = z.object({
  kind: z.literal("target"),
  slug: canonicalSlug,
  name: z.string().min(1),
  dbName: z.string(),
  workspace: z.custom<RecordId>(x => x instanceof RecordId),
});
const stored = z.object({
  authority: z.object({}).catchall(z.unknown()),
  operation_id: z.string().regex(idpOperation),
  slug: canonicalSlug,
  name: z.string().min(1),
  db_name: z.string(),
  role,
  ticket_required: z.boolean(),
  last_selected_at: z.string().datetime({ offset: true }).nullable().optional(),
});
const storedLookup = z.object({
  binding: z.string(),
  original_expires_at: z.string(),
  workspace: z.custom<RecordId>(x => x instanceof RecordId),
  slug: canonicalSlug,
});
const proofInput = z.strictObject({
  operationId: z.string().regex(idpOperation),
  subject: z.string().min(1).max(160),
  database: z.string().min(1).max(77),
  role,
  sourceDigest: z.string().regex(/^[a-zA-Z0-9_-]{43}$/u),
});

export type SelectionAuthorityRequest = z.infer<typeof proofInput>;
export const readSelectionAuthorityRequest = (value: unknown) => proofInput.safeParse(value);
type Authority = Record<string, unknown>;
type Seen = z.infer<typeof stored>;
type GetDatabase = (database: string, namespace: string) => Promise<{
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
}>;
type SelectionRoute = z.infer<typeof route>;
type SelectionResult =
  | { kind: "first" | "replay"; receipt: Seen }
  | { kind: "unsupported" | "rejected" | "uncertain" };
type BindingInput = Pick<SelectionReceiptTarget, "workspaceSlug"> & {
  subject: string;
  emailVerified: boolean;
  email: string;
  originalExp: string;
  sourceDigest: string;
  binding: string;
  requestId: string;
  route: SelectionRoute;
  previousDb: string;
  previousRole: string;
  previousDatabaseRole: string;
};

function identity(user: SessionUser, path: SelectionRoute, target: SelectionReceiptTarget, namespace: string): BindingInput | null {
  const parsed = selectionReceiptTarget.safeParse(target);
  const exp = user.raw.exp;
  if (!parsed.success || !user.subject || user.subject.length > 160 || typeof user.raw.iss !== "string" || !user.rawToken
    || typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000) || exp > 8_640_000_000_000) return null;
  const sourceDigest = createHash("sha256").update(user.rawToken).digest("base64url");
  const isAdmin = user.raw.ac === "admin";
  const viewer = viewerPolicyEnabled(target.workspaceSlug);
  const claims = user.raw.ns === namespace && isWorkspaceScopeTarget(user.raw.db) && (isAdmin || user.raw.ac === "participant")
    && Array.isArray(user.raw.RL) && user.raw.RL.length === 1 && (user.raw.RL[0] === (isAdmin ? "Owner" : "Editor") || (viewer && isAdmin && user.raw.RL[0] === "Viewer"));
  return {
    subject: user.subject, emailVerified: user.raw.email_verified === true, email: user.email ?? "",
    originalExp: new Date(exp * 1000).toISOString(), requestId: target.requestId,
    sourceDigest, binding: stableDigest(["selection-v1", namespace, path, user.raw.iss, user.subject,
      sourceDigest, target.workspaceSlug, stableDigest(target.proof)]),
    previousDatabaseRole: claims ? (user.raw.RL as string[])[0]! : "",
    previousDb: claims ? user.raw.db as string : "",
    previousRole: claims ? user.raw.ac as string : "",
    route: path, workspaceSlug: target.workspaceSlug,
  };
}

// Narrow, fail-closed support: exact explicit slug, one verified membership, current
// workspace/entitlements, and exact local role. Deliberately no legacy row/role repair.
const gate = `
  LET $now = time::now();
  LET $ws = SELECT id, status, db_name, slug, name, member_admission_revision,
    desired_entitlement, applied_entitlement, desired_quota_projection, applied_quota_projection FROM ONLY $workspace;
  LET $runtime = SELECT ledger_state, usage_trusted, last_native_audit_at, service_mode FROM workspace_quota_runtime
    WHERE workspace = $workspace LIMIT 2;
  LET $fixture = SELECT expires_at FROM test_subject WHERE subject = $subject LIMIT 2;
  LET $scopeAllowed = <datetime>$originalExp > $now AND $ws.status = 'active' AND $ws.db_name = $dbName AND $ws.slug = $workspaceSlug
    AND array::len($fixture) <= 1 AND ($fixture[0].expires_at = NONE OR $fixture[0].expires_at > $now);
  LET $pointerReady = $ws.desired_entitlement != NONE AND $ws.desired_entitlement = $ws.applied_entitlement
    AND $ws.desired_quota_projection != NONE AND $ws.desired_quota_projection = $ws.applied_quota_projection
    ;
  LET $healthy = array::len($runtime) = 1 AND $runtime[0].ledger_state = 'ready' AND $runtime[0].usage_trusted = true
    AND $runtime[0].last_native_audit_at != NONE AND $runtime[0].last_native_audit_at >= $now - 1d
    ;
  LET $readyToWrite = $pointerReady AND $runtime[0].service_mode INSIDE ['standard', 'grace'];
  LET $indexes = SELECT id, subject, role, email, last_selected_at FROM user_workspace_index
    WHERE workspace = $workspace AND db_name = $dbName AND disabled_at = NONE
    AND (subject = $subject OR ($mayBind AND subject = NONE AND $emailVerified AND email = $email)) LIMIT 2;
  LET $index = $indexes[0];
  LET $viewerPolicy = $viewerEnabled AND $index.role = "admin";
  ${workspaceViewerDecisionSql("$workspace", "$ws", "$runtime", "$now", "$viewerPolicy")}
  LET $databaseRole = IF $viewerPolicy { $viewerRole } ELSE IF $index.role = "admin" { "Owner" } ELSE { "Editor" };
  LET $roleAllowed = IF $viewerPolicy { $databaseRole != NONE } ELSE { $healthy AND $readyToWrite };

  LET $formerlyBound = IF $index.subject = NONE {
    SELECT VALUE id FROM user_workspace_index WHERE workspace = $workspace AND subject = $subject LIMIT 1
  } ELSE { [] };
  USE DB $dbName;
  LET $version = SELECT VALUE version FROM ONLY schema_version:current;
  LET $people = SELECT id, subject, email, is_admin, updated_at FROM user WHERE kind = 'human'
    AND disabled_at = NONE AND (subject = $subject OR ($mayBind AND $emailVerified AND subject = NONE AND email = $email)) LIMIT 2;
  LET $person = $people[0];
  LET $bound = $index.subject = $subject AND $person.subject = $subject;
  LET $pending = $mayBind AND $emailVerified AND $index.email = $email AND $person.email = $email
    AND $index.subject = NONE AND $person.subject = NONE AND array::len($formerlyBound) = 0;
  LET $permitted = IF $scopeAllowed AND $roleAllowed AND $ws.name != NONE AND $version >= 105 AND array::len($indexes) = 1 AND
    array::len($people) = 1 AND $person.updated_at != NONE AND $index.role INSIDE ['admin','participant']
    AND $person.is_admin = ($index.role = 'admin') AND ($bound OR $pending) { true } ELSE { false };
  USE DB _system;
`;

const readAuthority = `
  LET $epoch = IF $permitted {
    SELECT VALUE revision FROM ONLY type::record('workspace_selection_membership_epoch', record::id($index.id))
  } ELSE { NONE };
  USE DB $dbName;
  LET $seen = IF $permitted {
    SELECT subject, updated_at FROM ONLY $person.id
  } ELSE { NONE };
  LET $hint = IF $permitted { SELECT VALUE revision FROM ONLY type::record('workspace_member_recheck',$subject) } ELSE { NONE };
  USE DB _system;
  LET $baseGeneration = IF $permitted AND $seen.subject = $subject AND $epoch != NONE {
    {
      workspace: <string>$ws.id, index: <string>$index.id, person: <string>$person.id,
      role: $index.role, local: <string>$seen.updated_at, epoch: <string>$epoch,
      hint: IF $hint = NONE { '' } ELSE { <string>$hint },
      admission: $ws.member_admission_revision ?? 0,
      entitlement: <string>$ws.applied_entitlement, quota: <string>$ws.applied_quota_projection
    }
  } ELSE { NONE };
  LET $generation = IF $baseGeneration != NONE AND $databaseRole = "Viewer" { object::extend($baseGeneration, { workspace_read_only: true }) } ELSE { $baseGeneration };
`;

function extract(result: unknown): unknown {
  return Array.isArray(result) ? result.find(row => typeof row === "object" && row !== null && "kind" in row) : null;
}

export function createWorkspaceSelectionReceipts(deps: {
  namespace?: string; getDatabase?: GetDatabase; scheduleCleanup?: boolean;
} = {}) {
  const namespace = deps.namespace ?? env.SURREAL_NS;
  type System = Awaited<ReturnType<GetDatabase>>;
  // SQL uses USE DB within an explicit transaction. Do not leave a shared
  // pooled root session pointed at a workspace after an interrupted query.
  const system = <T>(run: (c: System) => Promise<T>): Promise<T> => deps.getDatabase
    ? deps.getDatabase("_system", namespace).then(run)
    : withRootDatabaseSessions(async get => run(await get("_system", namespace)));
  async function resolveTarget(c: System, slug: string) {
    const out = await c.query(`
      LET $rows = SELECT id, slug, name, db_name FROM workspace WHERE slug = $slug LIMIT 2;
      RETURN IF array::len($rows) = 1 { {
        kind: 'target', workspace: $rows[0].id, dbName: $rows[0].db_name, slug: $rows[0].slug, name: $rows[0].name
      } } ELSE { { kind: 'none' } };
      /* redact */
    `, { slug });
    const picked = sight.safeParse(extract(out));
    return picked.success && isWorkspaceScopeTarget(picked.data.dbName) ? picked.data : null;
  }

  const record = (requestId: string) => new RecordId("workspace_selection_receipt", stableDigest(["w5-selection-record/v1", requestId]));
  let nextCleanup = 0;
  const boundedCleanup = () => {
    if (!(deps.scheduleCleanup ?? deps.getDatabase === undefined) || Date.now() < nextCleanup) return;
    nextCleanup = Date.now() + 60_000;
    // Keep hash-only tombstones until the source JWT has expired, even though
    // they are readable only for sixty seconds. Never sweep on a replay.
    void system(c => c.query(`
      LET $now = time::now();
      LET $expired = SELECT id, original_expires_at FROM workspace_selection_receipt
        WHERE original_expires_at <= $now ORDER BY original_expires_at LIMIT 128;
      DELETE $expired.id WHERE original_expires_at <= $now RETURN NONE;
    `)).catch(() => console.warn("[workspace-selection-receipt] cleanup=unavailable"));
  };
  const initialParams = (input: BindingInput, target: z.infer<typeof sight>) => ({
    ...input, workspace: target.workspace, dbName: target.dbName,
    receipt: record(input.requestId),
    nonce: randomUUID(), mayBind: true, viewerEnabled: viewerPolicyEnabled(target.slug),
  });

  async function readCurrent(input: SelectionAuthorityRequest): Promise<{ revision: string; receipt: Seen } | null> {
    const parsed = proofInput.safeParse(input);
    if (!parsed.success || !isWorkspaceScopeTarget(input.database)) return null;
    let optedIn = false;
    const readOnce = () => system(async c => {
        const prior = await c.query(`
          LET $rows = SELECT workspace, slug, <string>original_expires_at AS original_expires_at, binding
              FROM workspace_selection_receipt WHERE operation_id = $operationId AND subject = $subject
              AND db_name = $database AND role = $role AND source_digest = $sourceDigest AND expires_at > time::now() LIMIT 2;
          RETURN IF array::len($rows) = 1 { { kind: 'target', receipt: $rows[0] } } ELSE { { kind: 'none' } };
          /* redact */
        `, input) as Array<{ kind?: string; receipt?: unknown }>;
        const raw = prior.find(row => row?.kind === "target")?.receipt;
        const saved = storedLookup.safeParse(raw);
        if (!saved.success) return null;
        optedIn = viewerPolicyEnabled(saved.data.slug);
        const result = await c.query(`
          BEGIN TRANSACTION;
          ${gate}
          ${readAuthority}
          LET $record = SELECT * FROM ONLY workspace_selection_receipt
            WHERE operation_id = $operationId AND subject = $subject AND db_name = $database
              AND role = $role AND source_digest = $sourceDigest AND expires_at > $now AND binding = $binding LIMIT 1;
          RETURN IF $permitted AND $bound AND $record != NONE AND $generation != NONE
            AND $record.authority = $generation { { kind: 'replay', receipt: $record } }
            ELSE IF $viewerPolicy AND $databaseRole = NONE { { kind: 'unavailable' } }
            ELSE { { kind: 'rejected' } };
          COMMIT TRANSACTION;
          /* redact */
        `, {
          ...input, binding: saved.data.binding, originalExp: saved.data.original_expires_at,
          dbName: input.database, workspaceSlug: saved.data.slug, workspace: saved.data.workspace,
          mayBind: false, email: "", emailVerified: false, viewerEnabled: optedIn,
        });
        const decision = extract(result);
        if (optedIn && typeof decision === "object" && decision !== null
            && Reflect.get(decision, "kind") === "unavailable") {
          throw new Error("Workspace decision temporarily unavailable");
        }
        if (typeof decision !== "object" || decision === null || Reflect.get(decision, "kind") !== "replay") return null;
        const row = stored.safeParse(Reflect.get(decision, "receipt"));
        if (!row.success) return null;
        return { revision: stableDigest(row.data.authority as Authority), receipt: row.data };
      });
    try { return await readOnce(); }
    catch {
      if (!optedIn) return null;
      // This is an independent current-authority read, not the operation that
      // created the receipt. Re-read it once; never return a cached authority.
      await Bun.sleep(50);
      try { return await readOnce(); } catch { return null; }
    }
  }

  return {
    /** No claim or write. Web can use this only before starting the logical operation. */
    async eligible(user: SessionUser, path: SelectionRoute, slug: string) {
      if (!canonicalSlug.safeParse(slug).success) return false;
      const syntheticNoWriteTarget = { workspaceSlug: slug, requestId: randomUUID(), proof: "A".repeat(43) };
      const base = identity(user, path, syntheticNoWriteTarget, namespace);
      if (base === null) return false;
      const readOnce = () => system(async c => {
          const target = await resolveTarget(c, slug);
          if (target === null) return false;
          const output = await c.query(`
            BEGIN TRANSACTION;
            ${gate}
            RETURN { kind: 'capability', allowed: $permitted, unavailable: $viewerPolicy AND $databaseRole = NONE };
            COMMIT TRANSACTION;
            /* redact */
          `, initialParams(base, target));
          const result = extract(output);
          if (viewerPolicyEnabled(slug) && typeof result === "object" && result !== null
              && Reflect.get(result, "unavailable") === true) {
            throw new Error("Workspace decision temporarily unavailable");
          }
          return typeof result === "object" && result !== null && Reflect.get(result, "allowed") === true;
        });
      try { return await readOnce(); }
      catch {
        if (!viewerPolicyEnabled(slug)) return false;
        // A failed capability read has no side effects. Only a new affirmative
        // result from current state can negotiate this operation.
        await Bun.sleep(50);
        try { return await readOnce(); } catch { return false; }
      }
    },

    async prepare(user: SessionUser, path: SelectionRoute, targetInput: SelectionReceiptTarget): Promise<SelectionResult> {
      const base = identity(user, path, targetInput, namespace);
      if (base === null) return { kind: "rejected" };
      try {
        return await system<SelectionResult>(async c => {
          const target = await resolveTarget(c, targetInput.workspaceSlug);
          if (target === null) return { kind: "rejected" };
          const values = initialParams(base, target);
          const result = await c.query(`
            BEGIN TRANSACTION;
            ${gate}
            LET $operation = string::concat(<string>time::millis($now), '.', $nonce);
            LET $ticketRequired = IF $route = 'startup' AND $previousDb = $dbName AND $previousRole = $index.role AND $previousDatabaseRole = $databaseRole
               { false } ELSE { true };
            LET $rows = IF $permitted {
              INSERT INTO workspace_selection_receipt {
                id: $receipt, binding: $binding, source_digest: $sourceDigest, subject: $subject, workspace: $workspace,
                slug: $workspaceSlug, name: $ws.name, db_name: $dbName, role: $index.role, operation_id: $operation,
                route: $route, last_selected_at: IF $ticketRequired OR $pending OR $route = 'switch' { <string>$now }
                    ELSE IF $index.last_selected_at != NONE { <string>$index.last_selected_at } ELSE { NONE },
                created_at: $now,
                expires_at: IF <datetime>$originalExp < $now + 60s { <datetime>$originalExp } ELSE { $now + 60s },
                original_expires_at: <datetime>$originalExp, ticket_required: $ticketRequired
              } ON DUPLICATE KEY UPDATE operation_id = operation_id RETURN AFTER
            } ELSE { [] };
            LET $record = $rows[0];
            LET $first = IF $record.operation_id = $operation { true } ELSE { false };
            USE DB $dbName;
            IF $first AND $pending { UPDATE $person.id SET subject = $subject RETURN NONE; };
            USE DB _system;
            IF $first AND ($pending OR $ticketRequired OR $route = 'switch') {
              UPDATE $index.id SET subject = $subject, last_selected_at = $now RETURN NONE;
            };
            IF $first {
              UPSERT type::record('workspace_selection_membership_epoch', record::id($index.id))
                SET revision = revision ?? rand::uuid() RETURN NONE;
            };
            ${readAuthority}
            IF $first AND $generation = NONE { THROW 'workspace-selection-authority-lost'; };
            IF $first { UPDATE $receipt SET authority = $generation RETURN NONE; };
            LET $finished = SELECT * FROM ONLY $receipt;
            RETURN
              IF $first AND $finished != NONE { { kind: 'first', receipt: $finished } }
              ELSE IF $permitted AND $bound AND $record != NONE AND $record.binding = $binding AND $record.expires_at > $now
                AND $generation != NONE AND $record.authority = $generation { { kind: 'replay', receipt: $record } }
              ELSE IF !$permitted { { kind: 'unsupported' } }
              ELSE { { kind: 'rejected' } };
            COMMIT TRANSACTION;
            /* redact */
          `, values);
          const decision = extract(result);
          if (typeof decision !== "object" || decision === null) return { kind: "uncertain" };
          const kind = Reflect.get(decision, "kind");
          if (kind !== "first" && kind !== "replay") return { kind: kind === "unsupported" ? "unsupported" : "rejected" };
          const row = stored.safeParse(Reflect.get(decision, "receipt"));
          if (!row.success || !isWorkspaceScopeTarget(row.data.db_name)) return { kind: "uncertain" };
          if (kind === "first") boundedCleanup();
          return { kind, receipt: row.data };
        });
      } catch {
        // A concurrent claimant may have committed, or our COMMIT reply may have
        // been lost. Check the exact durable receipt + present authority once;
        // never rerun or fall through into an old write path here.
        try {
          const candidate = await system(c => c.query(`
            LET $record = SELECT * FROM ONLY $receipt;
            RETURN IF $record != NONE AND $record.binding = $binding AND $record.expires_at > time::now()
              { { kind: 'candidate', receipt: $record } } ELSE { { kind: 'rejected' } };
            /* redact */
          `, { receipt: record(base.requestId), binding: base.binding }));
          const snapshot = extract(candidate);
          const row = stored.safeParse(snapshot === null || typeof snapshot !== "object" ? null : Reflect.get(snapshot, "receipt"));
          if (row.success) {
            const recovered = await readCurrent({
              operationId: row.data.operation_id, subject: user.subject, database: row.data.db_name,
              role: row.data.role, sourceDigest: base.sourceDigest,
            });
            if (recovered !== null) return { kind: "replay", receipt: recovered.receipt };
          }
        } catch { /* no proved committed result */ }
        return { kind: "uncertain" };
      }
    },

    async proof(input: SelectionAuthorityRequest) {
      const current = await readCurrent(input);
      if (current === null) return null;
      return current.receipt.authority.workspace_read_only === true
        ? { revision: current.revision, workspaceReadOnly: true as const }
        : current.revision;
    },

    async current(user: SessionUser, receipt: Seen) {
      const proof = await readCurrent({
        operationId: receipt.operation_id, subject: user.subject, database: receipt.db_name,
        role: receipt.role, sourceDigest: createHash("sha256").update(user.rawToken).digest("base64url"),
      });
      return proof !== null && proof.revision === stableDigest(receipt.authority as Authority);
    },
  };
}
