import type {
  HostedRetentionPreview, HostedRetentionWorkspace, OpsPage, OpsTarget, PendingPaddleSubscription, PrivacyRequestView,
} from "@surreal-ck/shared/ops-legal-billing";
import { DateTime, RecordId, type StringRecordId, type SurrealSession } from "surrealdb";
import type { PaddleEnvironment } from "../billing/paddle-api";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { hostedRetentionWindow, listHostedRetentionCandidates } from "../workspaces/hosted-retention";

export type OpsControlDb = Pick<SurrealSession, "query">;
const pageSize = 50;
const transactionRetry = { attempts: 3, retryDelay: 20, retryable: isAtomicConflict };

function page<Row, View>(rows: Row[], offset: number, map: (row: Row) => View): OpsPage<View> {
  return {
    items: rows.slice(0, pageSize).map(map),
    nextOffset: rows.length > pageSize ? offset + pageSize : null,
  };
}

type PrivacyRow = {
  id: RecordId;
  kind: PrivacyRequestView["kind"];
  jurisdiction: PrivacyRequestView["jurisdiction"];
  original_request?: RecordId;
  received_at: DateTime;
  due_at: DateTime;
  responded_at?: DateTime;
  decision?: NonNullable<PrivacyRequestView["decision"]>;
  exit_subject?: string;
  exit_workspace?: RecordId;
  exit_withdrawn_at?: DateTime;
  exit_cooling_days?: number;
  response_summary_ref?: string;
};

function privacyView(row: PrivacyRow): PrivacyRequestView {
  return {
    id: String(row.id),
    kind: row.kind,
    jurisdiction: row.jurisdiction,
    originalRequestId: row.original_request?.toString() ?? null,
    receivedAt: row.received_at.toDate().toISOString(),
    dueAt: row.due_at.toDate().toISOString(),
    respondedAt: row.responded_at?.toDate().toISOString() ?? null,
    decision: row.decision ?? null,
    responseSummaryRef: row.response_summary_ref ?? null,
    ...(row.exit_subject ? { exitIntake: {
      subject: row.exit_subject, workspace: row.exit_workspace?.toString() ?? null,
      withdrawnAt: row.exit_withdrawn_at?.toDate().toISOString() ?? null, coolingDays: row.exit_cooling_days ?? null,
    } } : {}),
    overdue: !row.responded_at && row.due_at.toDate().getTime() <= Date.now(),
  };
}

export async function listPrivacyRequests(db: OpsControlDb, offset: number, includeResponded: boolean) {
  const [rows] = await db.query<[PrivacyRow[]]>(`
    SELECT id, kind, jurisdiction, original_request, received_at, due_at, responded_at, decision, response_summary_ref,
        exit_subject, exit_workspace, exit_withdrawn_at, exit_cooling_days
      FROM privacy_request WHERE $includeResponded OR responded_at = NONE
      ORDER BY due_at ASC, id ASC LIMIT $limit START AT $offset TIMEOUT 15s;
  `, { includeResponded, limit: pageSize + 1, offset }).collect();
  return page(rows, offset, privacyView);
}

export async function registerPrivacyRequest(db: OpsControlDb, input: {
  caseKey: string;
  kind: PrivacyRequestView["kind"];
  jurisdiction: PrivacyRequestView["jurisdiction"];
  receivedAt: DateTime;
  originalRequestId?: StringRecordId;
}, actor: string) {
  type Failure = "case_conflict" | "original_invalid" | "invalid_date";
  const results = await db.query<(PrivacyRow | Failure | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $current = SELECT * FROM ONLY $id;
    LET $result = IF $current != NONE {
      IF $current.kind = $kind AND $current.jurisdiction = $jurisdiction
        AND $current.received_at = $receivedAt AND $current.original_request = $originalRequestId {
        $current;
      } ELSE { "case_conflict" };
    } ELSE IF $receivedAt > time::now() {
      "invalid_date";
    } ELSE IF $kind = "appeal" AND ($originalRequestId.kind = "appeal"
      OR $originalRequestId.decision != "denied" OR $originalRequestId.responded_at = NONE
      OR $receivedAt < $originalRequestId.responded_at) {
      "original_invalid";
    } ELSE {
      LET $row = CREATE ONLY $id SET kind = $kind, jurisdiction = $jurisdiction,
        received_at = $receivedAt, original_request = $originalRequestId;
      INSERT INTO ops_legal_billing_audit {
        action: "privacy.registered", target: $id, actor_subject: $actor, effective_at: $receivedAt
      };
      $row;
    };
    RETURN $result;
    COMMIT TRANSACTION;
  `, { ...input, id: new RecordId("privacy_request", input.caseKey), actor })
    .retry(transactionRetry).collect();
  const result = results.find((value) => value != null);
  if (!result) throw new Error("missing privacy registration result");
  return typeof result === "string" ? result : privacyView(result);
}

export async function recordPrivacyResponse(db: OpsControlDb, input: {
  id: StringRecordId;
  respondedAt: DateTime;
  decision: NonNullable<PrivacyRequestView["decision"]>;
  responseSummaryRef: string;
}, actor: string) {
  type Failure = "not_found" | "already_responded" | "invalid_date" | "intake_only";
  const results = await db.query<(PrivacyRow | Failure | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $current = SELECT * FROM ONLY $id;
    LET $result = IF $current = NONE {
      "not_found";
    } ELSE IF $current.responded_at != NONE {
      IF $current.responded_at = $respondedAt AND $current.decision = $decision
        AND $current.response_summary_ref = $responseSummaryRef { $current }
      ELSE { "already_responded" };
    } ELSE IF $current.exit_subject != NONE AND $decision = "fulfilled" {
      "intake_only"
    } ELSE IF $respondedAt < $current.received_at OR $respondedAt > time::now() {
      "invalid_date";
    } ELSE {
      LET $row = UPDATE ONLY $id SET responded_at = $respondedAt, decision = $decision,
        response_summary_ref = $responseSummaryRef;
      INSERT INTO ops_legal_billing_audit {
        action: "privacy.responded", target: $id, actor_subject: $actor, effective_at: $respondedAt
      };
      $row;
    };
    RETURN $result;
    COMMIT TRANSACTION;
  `, { ...input, actor }).retry(transactionRetry).collect();
  const result = results.find((value) => value != null);
  if (!result) throw new Error("missing privacy response result");
  return typeof result === "string" ? result : privacyView(result);
}

type HostedWorkspaceRow = {
  id: RecordId;
  slug: string;
  name: string;
  status: "active" | "archived";
  updated_at: DateTime;
  hosted_subscription_ended_at?: DateTime;
  hosted_export_handoff_ref?: string;
  hosted_retention_hold?: boolean;
  hosted_purge_started_at?: DateTime;
};

function hostedWorkspaceView(row: HostedWorkspaceRow, now: Date): HostedRetentionWorkspace {
  const window = row.hosted_subscription_ended_at ? hostedRetentionWindow(row.hosted_subscription_ended_at, now) : null;
  return {
    id: String(row.id),
    key: row.slug,
    name: row.name,
    status: row.status,
    updatedAt: row.updated_at.toISOString(),
    endedAt: window?.endedAt ?? null,
    deleteAfter: window?.deleteAfter ?? null,
    daysUntilDelete: window?.daysUntilDelete ?? null,
    exportHandoffRef: row.hosted_export_handoff_ref ?? null,
    hold: row.hosted_retention_hold === true,
    purgeStarted: row.hosted_purge_started_at != null,
  };
}

export async function findHostedWorkspaces(db: OpsControlDb, query: string) {
  const [rows] = await db.query<[HostedWorkspaceRow[]]>(`
    SELECT id, slug, name, status, updated_at, hosted_subscription_ended_at, hosted_export_handoff_ref,
      hosted_retention_hold, hosted_purge_started_at FROM workspace
    WHERE status INSIDE ["active", "archived"] AND test_expires_at = NONE AND test_origin = NONE
      AND ((<string> id) = $query OR string::lowercase(slug) CONTAINS $needle OR string::lowercase(name) CONTAINS $needle)
    ORDER BY slug LIMIT $limit TIMEOUT 15s;
  `, { query, needle: query.toLowerCase(), limit: pageSize }).collect();
  const now = new Date();
  return rows.map((row) => hostedWorkspaceView(row, now));
}

export async function previewHostedRetention(db: OpsControlDb): Promise<HostedRetentionPreview> {
  const now = new Date();
  const { candidates, missingExportHandoff } = await listHostedRetentionCandidates(db, now);
  return {
    missingExportHandoff,
    candidates: candidates.map((row) => ({
      id: String(row.id), key: row.slug, name: row.name, purgeStarted: row.hosted_purge_started_at != null,
      ...hostedRetentionWindow(row.hosted_subscription_ended_at, now),
    })),
  };
}

type HostedRetentionChange = { workspaceId: StringRecordId; expectedUpdatedAt: DateTime } & (
  | { action: "register"; endedAt: DateTime; exportHandoffRef: string }
  | { action: "clear" }
  | { action: "set_hold"; hold: boolean }
);

export async function changeHostedRetention(db: OpsControlDb, input: HostedRetentionChange, actor: string) {
  const changes = input.action === "register"
    ? { hosted_subscription_ended_at: input.endedAt, hosted_export_handoff_ref: input.exportHandoffRef }
    : input.action === "clear"
      ? { hosted_subscription_ended_at: undefined, hosted_export_handoff_ref: undefined }
      : { hosted_retention_hold: input.hold };
  const action = input.action === "register" ? "hosted.registered" : input.action === "clear" ? "hosted.cleared"
    : input.hold ? "hosted.hold_set" : "hosted.hold_released";
  type Failure = "not_found" | "unavailable" | "stale" | "invalid_date";
  const results = await db.query<(HostedWorkspaceRow | Failure | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $current = SELECT * FROM ONLY $workspaceId;
    LET $result = IF $current = NONE {
      "not_found";
    } ELSE IF $current.hosted_purge_started_at != NONE OR $current.test_origin != NONE OR $current.test_expires_at != NONE
      OR $current.status NOTINSIDE ["active", "archived"] OR ($action = "hosted.registered" AND $current.status != "active") {
      "unavailable";
    } ELSE IF $current.updated_at != $expectedUpdatedAt {
      "stale";
    } ELSE IF $effectiveAt != NONE AND $effectiveAt > time::now() {
      "invalid_date";
    } ELSE {
      LET $row = UPDATE ONLY $workspaceId MERGE $changes;
      INSERT INTO ops_legal_billing_audit {
        action: $action, target: $workspaceId, actor_subject: $actor, effective_at: $effectiveAt
      };
      $row;
    };
    RETURN $result;
    COMMIT TRANSACTION;
  `, {
    workspaceId: input.workspaceId, expectedUpdatedAt: input.expectedUpdatedAt, changes, action, actor,
    effectiveAt: input.action === "register" ? input.endedAt : undefined,
  }).retry(transactionRetry).collect();
  const result = results.find((value) => value != null);
  if (!result) throw new Error("missing hosted retention result");
  return typeof result === "string" ? result : hostedWorkspaceView(result, new Date());
}

type PendingPaddleRow = {
  purchase_id: string;
  annual: boolean;
  customer_id?: string;
  hosted_price_code?: string;
  seat_quantity?: number;
  status: string;
  quota_state: PendingPaddleSubscription["quotaState"];
  auto_review_reason?: PendingPaddleSubscription["reviewReason"];
};

export async function listPendingPaddleClaims(db: OpsControlDb, environment: PaddleEnvironment, offset: number): Promise<OpsPage<PendingPaddleSubscription>> {
  const [rows] = await db.query<[PendingPaddleRow[]]>(`
    SELECT transaction_id ?? subscription_id AS purchase_id, record::tb(id) = "billing_transaction" AS annual,
      customer_id, hosted_price_code, seat_quantity, status, quota_state,
      (IF fn::paddle_has_duplicate_checkout_review(id) { "duplicate_active_subscription" } ELSE { auto_review_reason }) AS auto_review_reason
    FROM billing_subscription, billing_transaction
    WHERE environment = $environment AND (
      (record::tb(id) = "billing_subscription" AND quota_state = "pending_claim")
      OR (quota_state = "review_required" AND (
        fn::paddle_has_duplicate_checkout_review(id) OR auto_review_reason = "product_mapping_missing"
      ))
      OR ($environment = "production" AND quota_state = "review_required" AND quota_claim = NONE AND auto_review_reason != NONE))
    ORDER BY purchase_id LIMIT $limit START AT $offset TIMEOUT 15s;
  `, { environment, limit: pageSize + 1, offset }).collect();
  return page(rows, offset, (row) => ({
    subscriptionId: row.purchase_id, ...(row.annual ? { purchaseKind: "annual_transaction" as const } : {}),
    customerId: row.customer_id ?? null, planCode: row.hosted_price_code ?? null,
    seatQuantity: row.seat_quantity ?? null, status: row.status, quotaState: row.quota_state,
    ...(row.auto_review_reason ? { reviewReason: row.auto_review_reason } : {}),
  }));
}

export async function findPaddleClaimTargets(db: OpsControlDb, kind: "workspace" | "billing_account", query: string): Promise<OpsTarget[]> {
  const key = kind === "workspace" ? "slug" : "account_key";
  const [rows] = await db.query<[{ id: RecordId; name: string; key: string }[]]>(`
    SELECT id, name, ${key} AS key FROM ${kind} WHERE status = "active"
      AND ((<string> id) = $query OR string::lowercase(${key}) CONTAINS $needle OR string::lowercase(name) CONTAINS $needle)
    ORDER BY key LIMIT $limit TIMEOUT 15s;
  `, { query, needle: query.toLowerCase(), limit: pageSize }).collect();
  return rows.map((row) => ({ ...row, id: String(row.id) }));
}
