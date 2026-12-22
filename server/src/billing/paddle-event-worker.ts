import { DateTime, type RecordId, type SurrealSession } from "surrealdb";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { sendOpsAlert } from "../ops-alert/ops-alert";
import { createPaddleEventProcessor, paddleEventFromStorage, type PaddleEnvironment } from "./paddle-store";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lastRecord(result: unknown): UnknownRecord | undefined {
  if (!Array.isArray(result)) return undefined;
  for (let index = result.length - 1; index >= 0; index -= 1) {
    const value = result[index];
    if (isRecord(value)) return value;
  }
  return undefined;
}

function firstRecord(result: unknown): UnknownRecord | undefined {
  if (!Array.isArray(result)) return isRecord(result) ? result : undefined;
  const first = result[0];
  if (isRecord(first)) return first;
  if (Array.isArray(first)) return first.find(isRecord);
  return undefined;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`paddle-event-state-${field}-invalid`);
  return value;
}

function integer(value: unknown, field: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw new Error(`paddle-event-state-${field}-invalid`);
}

function addMilliseconds(value: DateTime, milliseconds: number): DateTime {
  return DateTime.fromEpochNanoseconds(value.nanoseconds + BigInt(milliseconds) * 1_000_000n);
}

function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("Hosted workspace quota recovery is still pending")) return "hosted_write_recovery_pending";
  if (isAtomicConflict(error)) return "transaction_conflict";
  return error instanceof Error && error.name ? error.name : "paddle_event_processing_failed";
}

function retryable(error: unknown): boolean {
  if (isAtomicConflict(error)) return true;
  if (isRecord(error) && error.retryable === false) return false;
  return true;
}

type ClaimedEventState = Readonly<{
  id: unknown;
  billing_event: unknown;
  event_id: string;
  event_type: string;
  environment: PaddleEnvironment;
  occurred_at: DateTime;
  attempt_count: number;
  fencing_token: number;
  checkout_claim?: RecordId;
}>;

function parseClaim(row: UnknownRecord): ClaimedEventState {
  const environment = requiredString(row.environment, "environment");
  if (environment !== "sandbox" && environment !== "production") throw new Error("paddle-event-state-environment-invalid");
  if (!(row.occurred_at instanceof DateTime)) throw new Error("paddle-event-state-occurred-at-invalid");
  return {
    id: row.id,
    billing_event: row.billing_event,
    event_id: requiredString(row.event_id, "event-id"),
    event_type: requiredString(row.event_type, "event-type"),
    environment,
    occurred_at: row.occurred_at,
    attempt_count: integer(row.attempt_count, "attempt-count"),
    fencing_token: integer(row.fencing_token, "fencing-token"),
    checkout_claim: row.checkout_claim as RecordId | undefined,
  };
}

export type PaddleEventWorkerResult = "idle" | "processed" | "retry_scheduled" | "terminal_failed" | "lease_lost";

/** 只在可执行候选上核对同订阅/交易的顺序和活动租约；空轮仍只有一次领取查询。 */
export const SELECT_PADDLE_EVENT_CANDIDATE = `
  SELECT * FROM billing_event_state
  WHERE (
      state = "pending"
      OR (state = "failed" AND next_attempt_at != NONE AND next_attempt_at <= $claimAt)
      OR (state = "processing" AND (lease_expires_at = NONE OR lease_expires_at <= $claimAt))
    )
    AND (order_subscription = NONE OR (
      SELECT VALUE id FROM billing_event_state WITH INDEX billing_event_state_order_subscription
      WHERE order_subscription = $parent.order_subscription
        AND state INSIDE ["pending", "processing", "failed"]
        AND (
          occurred_at < $parent.occurred_at
          OR (occurred_at = $parent.occurred_at AND event_id < $parent.event_id)
          OR (state = "processing" AND lease_expires_at > $claimAt)
        )
      LIMIT 1
    )[0] = NONE)
    AND (order_transaction = NONE OR (
      SELECT VALUE id FROM billing_event_state WITH INDEX billing_event_state_order_transaction
      WHERE order_transaction = $parent.order_transaction
        AND state INSIDE ["pending", "processing", "failed"]
        AND (
          occurred_at < $parent.occurred_at
          OR (occurred_at = $parent.occurred_at AND event_id < $parent.event_id)
          OR (state = "processing" AND lease_expires_at > $claimAt)
        )
      LIMIT 1
    )[0] = NONE)
  ORDER BY occurred_at ASC, event_id ASC
  LIMIT 1
`;

/** Paddle webhook 的有序投影器。HTTP 入口先可靠落库；此处可跨实体领取，同一实体
 * 已入队事件按发生时间及 event_id 串行，仍使用原租约和 fencing 防止过期结算。
 */
export class PaddleEventWorker {
  constructor({
    getDb = () => getRootDatabaseSession("_system"),
    processEvent = createPaddleEventProcessor(getDb),
    workerId = `paddle-event-worker:${crypto.randomUUID()}`,
    leaseMs = 60_000,
    maxAttempts = 8,
    baseRetryMs = 1_000,
    alert = sendOpsAlert,
    now = () => DateTime.now(),
  }: {
    getDb?: () => Promise<Pick<SurrealSession, "query" | "beginTransaction">>;
    processEvent?: ReturnType<typeof createPaddleEventProcessor>;
    workerId?: string;
    leaseMs?: number;
    maxAttempts?: number;
    baseRetryMs?: number;
    alert?: typeof sendOpsAlert;
    now?: () => DateTime;
  } = {}) {
    this.getDb = getDb;
    this.processEvent = processEvent;
    this.workerId = workerId;
    this.leaseMs = leaseMs;
    this.maxAttempts = maxAttempts;
    this.baseRetryMs = baseRetryMs;
    this.alert = alert;
    this.now = now;
  }

  private readonly getDb: () => Promise<Pick<SurrealSession, "query" | "beginTransaction">>;
  private readonly processEvent: ReturnType<typeof createPaddleEventProcessor>;
  private readonly workerId: string;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly baseRetryMs: number;
  private readonly alert: typeof sendOpsAlert;
  private readonly now: () => DateTime;

  async runOnce(): Promise<PaddleEventWorkerResult> {
    const db = await this.getDb();
    const claim = await this.claimNext(db);
    if (!claim) return "idle";

    try {
      const eventRow = firstRecord(await db.query("SELECT * FROM ONLY $event;", { event: claim.billing_event }).collect());
      if (!eventRow) throw new Error("paddle-event-row-missing");
      const event = paddleEventFromStorage({
        event_id: claim.event_id,
        event_type: claim.event_type,
        occurred_at: claim.occurred_at,
        notification_id: requiredString(eventRow.notification_id, "notification-id"),
        data: isRecord(eventRow.data) ? eventRow.data : {},
      });
      await this.processEvent(claim.environment, event, undefined, claim.checkout_claim);
      const settled = await this.settle(db, claim, {
        state: "processed",
        processedAt: this.now(),
      });
      return settled ? "processed" : "lease_lost";
    } catch (error) {
      const canRetry = retryable(error) && claim.attempt_count < this.maxAttempts;
      const code = errorCode(error);
      const nextAttemptAt = canRetry
        ? addMilliseconds(this.now(), Math.min(30_000, this.baseRetryMs * 2 ** (claim.attempt_count - 1)))
        : undefined;
      const settled = await this.settle(db, claim, {
        state: canRetry ? "failed" : "terminal_failed",
        nextAttemptAt,
        errorCode: code,
      });
      if (!settled) return "lease_lost";
      if (!canRetry) {
        await this.alert({
          key: `paddle-webhook-event:${claim.environment}:${claim.event_id}`,
          severity: "critical",
          title: "Paddle webhook 内部处理最终失败",
          detail: {
            environment: claim.environment,
            eventId: claim.event_id,
            eventType: claim.event_type,
            attempts: claim.attempt_count,
            errorCode: code,
          },
        });
        return "terminal_failed";
      }
      return "retry_scheduled";
    }
  }

  private async claimNext(db: Pick<SurrealSession, "query">): Promise<ClaimedEventState | undefined> {
    const leaseExpiresAt = addMilliseconds(this.now(), this.leaseMs);
    const result = await retryAtomicConflict(async () => db.query(`
      BEGIN TRANSACTION;
      LET $claimAt = time::now();
      LET $candidate = (${SELECT_PADDLE_EVENT_CANDIDATE})[0];
      LET $claimed = IF $candidate = NONE { NONE } ELSE {
        -- 行级 fencing 保护结算；在此另写同一实体的点记录，避免并行事务因迟到
        -- 通知选中同实体的不同事件并同时领取。竞争在提交时失败且重新求候选。
        FOR $lane IN [$candidate.order_subscription, $candidate.order_transaction].filter(|$item| $item != NONE) {
          UPSERT ONLY $lane SET fencing_version = (fencing_version ?? 0) + 1 RETURN NONE;
        };
        (UPDATE $candidate.id SET
          state = "processing",
          attempt_count += 1,
          fencing_token += 1,
          lease_owner = $owner,
          lease_expires_at = $leaseExpiresAt,
          next_attempt_at = NONE
        RETURN AFTER)[0]
      };
      RETURN $claimed;
      COMMIT TRANSACTION;
    `, { owner: this.workerId, leaseExpiresAt }).collect(), undefined, 3);
    const row = lastRecord(result);
    return row && parseClaim(row);
  }

  private async settle(db: Pick<SurrealSession, "query">, claim: ClaimedEventState, outcome: Readonly<{
    state: "processed" | "failed" | "terminal_failed";
    processedAt?: DateTime;
    nextAttemptAt?: DateTime;
    errorCode?: string;
  }>): Promise<boolean> {
    const result = await db.query(`
      BEGIN TRANSACTION;
      LET $current = SELECT * FROM ONLY $stateId;
      LET $settled = IF $current != NONE
        AND $current.state = "processing"
        AND $current.lease_owner = $owner
        AND $current.fencing_token = $fencingToken {
        (UPDATE $stateId SET
          state = $state,
          lease_owner = NONE,
          lease_expires_at = NONE,
          next_attempt_at = $nextAttemptAt,
          processed_at = IF $processedAt != NONE { $processedAt } ELSE { processed_at },
          last_error_code = $errorCode,
          last_error_details = IF $errorCode != NONE { { retryable: $nextAttemptAt != NONE } } ELSE { NONE }
        RETURN AFTER)[0]
      } ELSE { NONE };
      RETURN $settled != NONE;
      COMMIT TRANSACTION;
    `, {
      stateId: claim.id,
      owner: this.workerId,
      fencingToken: claim.fencing_token,
      state: outcome.state,
      processedAt: outcome.processedAt,
      nextAttemptAt: outcome.nextAttemptAt,
      errorCode: outcome.errorCode,
    }).collect();
    return Array.isArray(result) && result.some((value) => value === true);
  }
}
