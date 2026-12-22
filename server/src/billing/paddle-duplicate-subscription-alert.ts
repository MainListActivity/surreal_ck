import { RecordId, type SurrealSession } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import type { PaddleEnvironment } from "./paddle-api";

type Duplicate = {
  id: RecordId;
  environment: PaddleEnvironment;
  workspace: RecordId;
  subscription_id: string;
  existing_subscription_id: string;
};

export async function dispatchDuplicateSubscriptionAlerts(
  db: Pick<SurrealSession, "query">, deliver = deliverCompanyOpsAlert,
  scope?: { environment: PaddleEnvironment; subscriptionId: string },
) {
  // Persisted outbox + recipient's stable key lets a failed/unknown delivery be retried without a second incident.
  const [due] = await db.query<[Duplicate[]]>(`
    SELECT id, environment, workspace, subscription_id, existing_subscription_id
    FROM paddle_duplicate_subscription_alert
    WHERE delivered_at = NONE AND next_attempt_at <= time::now() AND ($only = NONE OR id = $only)
    ORDER BY id LIMIT 20;
  `, { only: scope ? new RecordId("paddle_duplicate_subscription_alert", [scope.environment, scope.subscriptionId]) : undefined }).collect();
  for (const row of due) {
    const [claim] = await db.query<[RecordId | undefined]>(`
      UPDATE ONLY $id SET next_attempt_at = time::now() + 1m
        WHERE delivered_at = NONE AND next_attempt_at <= time::now() RETURN VALUE id;
    `, { id: row.id }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
    if (!claim) continue;
    try {
      await deliver({
        key: `paddle-duplicate-subscription:${row.environment}:${row.subscription_id}`,
        severity: "critical",
        title: "Paddle 工作区出现两份有效订阅，未发放重复权益",
        detail: { environment: row.environment, workspace: String(row.workspace),
          subscriptionId: row.subscription_id, existingSubscriptionId: row.existing_subscription_id },
      });
      await db.query("UPDATE $id SET delivered_at = time::now() RETURN NONE;", { id: row.id }).collect();
    } catch (error) {
      console.warn("[paddle-duplicate-subscription] 公司告警未确认，将重试", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
}
