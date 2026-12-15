import { createHash } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { RecordId, type DateTime } from "surrealdb";
import { z } from "zod";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import type { OpsControlDb } from "../ops/legal-billing";

// 这些值仅用于告知和登记；不授权任何人读取附件，不启用删除或自动处置。
export function exitPolicy(source: Record<string, string | undefined> = process.env) {
  const days = (value?: string) => value && /^[1-9]\d{0,3}$/u.test(value) ? Number(value) : null;
  const roles = source.WORKSPACE_EXIT_ATTACHMENT_CUSTODIAN_ROLES?.split(",").map((role) => role.trim());
  return {
    coolingDays: days(source.WORKSPACE_EXIT_COOLING_DAYS),
    retentionDays: days(source.WORKSPACE_EXIT_ATTACHMENT_RETENTION_DAYS),
    custodianRoles: roles?.length && roles.length <= 8 && roles.every((role) => /^[a-z][a-z0-9._-]{0,39}$/u.test(role))
      ? roles : null,
  };
}

type Row = {
  id: RecordId;
  received_at: DateTime;
  due_at: DateTime;
  exit_cooling_days?: number;
  exit_withdrawn_at?: DateTime;
  responded_at?: DateTime;
  decision?: "denied" | "referred" | "fulfilled";
};

export function exitReceipt(row: Row) {
  const received = row.received_at.toDate();
  return {
    caseKey: String(row.id.id),
    receivedAt: received.toISOString(),
    dueAt: row.due_at.toDate().toISOString(),
    coolingUntil: row.exit_cooling_days
      ? new Date(received.getTime() + row.exit_cooling_days * 86400000).toISOString() : null,
    withdrawnAt: row.exit_withdrawn_at?.toDate().toISOString() ?? null,
    respondedAt: row.responded_at?.toDate().toISOString() ?? null,
    decision: row.decision ?? null,
    status: row.exit_withdrawn_at ? "withdrawn" : row.responded_at ? "responded" : "accepted",
    attachments: "retained",
    deletionConfirmed: false,
  };
}

const input = z.strictObject({
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("account") }),
    z.strictObject({ kind: z.literal("workspace"), slug: z.string().min(1).max(100) }),
  ]),
  operation: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("status") }),
    z.strictObject({ action: z.literal("request"), confirmed: z.literal(true), previous: z.uuid().nullable() }),
    z.strictObject({ action: z.literal("withdraw"), caseKey: z.uuid() }),
  ]),
});

type GetDb = (database: string) => Promise<OpsControlDb>;
const denied = () => new HttpError(403, "exit-forbidden", "无法确认申请权限");
async function resolveAdmin(getDb: GetDb, db: OpsControlDb, subject: string, slug: string, tokenDb: unknown) {
  const [matches] = await db.query<{ workspace: RecordId; db_name: string }[][]>(`
    SELECT workspace, db_name FROM user_workspace_index WHERE subject = $subject
      AND disabled_at = NONE AND role = "admin" AND workspace.slug = $slug
      AND workspace.status = "active" AND workspace.db_name = db_name LIMIT 2;
  `, { subject, slug }).collect();
  const row = matches[0];
  if (matches.length !== 1 || !row || row.db_name !== tokenDb || !/^ws_[A-Za-z0-9_]+$/u.test(row.db_name)) throw denied();
  const workspace = await getDb(row.db_name);
  const [members] = await workspace.query<{ is_admin: boolean }[][]>(`
    SELECT is_admin FROM user WHERE kind = "human" AND subject = $subject AND disabled_at = NONE LIMIT 2;
  `, { subject }).collect();
  if (members.length !== 1 || members[0]?.is_admin !== true) throw denied();
  return row.workspace;
}

export async function processExit(db: OpsControlDb, subject: string, workspace: RecordId | undefined,
  operation: z.infer<typeof input>["operation"]) {
  const policy = exitPolicy();
  const slot = new RecordId("exit_intake_slot", createHash("sha256")
    .update(JSON.stringify([subject, workspace?.toString() ?? null])).digest("hex"));
  const expected = operation.action === "withdraw" ? operation.caseKey : operation.action === "request" ? operation.previous : null;
  const params = { slot, subject, workspace, action: operation.action,
    expected: expected ? new RecordId("privacy_request", expected) : undefined,
    nextId: new RecordId("privacy_request", crypto.randomUUID()),
    cooling: policy.coolingDays ?? undefined };
  // 只读状态与变更均按主体+不可变工作区 ID 定位。previous 防止旧重试在撤回后再次立案。
  const results = await db.query<(Row | "empty" | "conflict" | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $pointer = SELECT * FROM ONLY $slot;
    LET $prior = $pointer.latest;
    LET $item = IF $prior != NONE { SELECT * FROM ONLY $prior } ELSE { NONE };
    LET $outcome = IF $pointer != NONE AND ($item = NONE OR $item.exit_subject != $subject OR $item.exit_workspace != $workspace) {
      "conflict"
    } ELSE IF $action = "status" {
      $item ?? "empty"
    } ELSE IF $action = "withdraw" {
      IF $prior != $expected OR $item = NONE { "conflict" }
      ELSE IF $item.exit_withdrawn_at != NONE { $item }
      ELSE IF $item.responded_at != NONE { "conflict" }
      ELSE { UPDATE ONLY $prior SET exit_withdrawn_at = time::now() }
    } ELSE IF $item != NONE AND $item.responded_at = NONE AND $item.exit_withdrawn_at = NONE {
      $item
    } ELSE IF $prior != $expected {
      "conflict"
    } ELSE {
      LET $received = time::now();
      LET $created = CREATE ONLY $nextId SET kind = "deletion", jurisdiction = "unknown",
        received_at = $received, exit_subject = $subject, exit_workspace = $workspace, exit_cooling_days = $cooling;
      UPSERT ONLY $slot SET latest = $nextId;
      INSERT INTO ops_legal_billing_audit {
        action: "privacy.registered", target: $nextId, actor_subject: $subject, effective_at: $received
      };
      $created
    };
    RETURN $outcome;
    COMMIT TRANSACTION;
  `, params).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
  const row = results.find((value) => value != null);
  if (!row) throw new Error("exit-intake-no-result");
  if (row === "conflict") throw new HttpError(409, "exit-state-changed", "请重新核对申请状态");
  return { policy, receipt: row === "empty" ? null : exitReceipt(row) };
}

export function createExitIntakeRoutes(getDb: GetDb = (name) => getRootDatabaseSession(name),
  auth: MiddlewareHandler<AppBindings> = requireOidc()) {
  return new Hono<AppBindings>().post("/api/exit-intake", auth, async (c) => {
    c.header("Cache-Control", "no-store");
    const parsed = input.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, "exit-invalid", "请核对申请内容");
    const { target, operation } = parsed.data;
    const { subject, raw } = c.var.user;
    if (!subject || raw?.client_id === subject || raw?.grant_type === "client_credentials") throw denied();
    try {
      const db = await getDb("_system");
      const workspace = target.kind === "account" ? undefined
        : await resolveAdmin(getDb, db, subject, target.slug, raw?.db);
      return c.json(await processExit(db, subject, workspace, operation));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "exit-unavailable", "请稍后核对申请状态");
    }
  });
}
