import { DateTime, StringRecordId } from "surrealdb";
import { toStringRecordId } from "../db/surreal-values";
import type { EntitlementRefreshPort } from "./subscription-lifecycle";
import type { SweepPageHandler, SweepPageResult } from "./sweeps";

export type LifecycleBoundaryQueryClient = Readonly<{
  query<T = unknown>(
    sql: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
}>;

function dueWorkspaces(result: unknown): { workspace: StringRecordId; paddleEvent?: string }[] {
  const statements = Array.isArray(result) ? result : [];
  const rows = [...statements].reverse().find((statement) =>
    Array.isArray(statement)
    && statement.some((row) =>
      typeof row === "object"
      && row !== null
      && !Array.isArray(row)
      && "id" in row
    )
  );
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    if (typeof row !== "object" || row === null || !("id" in row)) return [];
    const workspace = toStringRecordId(row.id);
    if (!workspace) return [];
    const paddleEvent = "paddle_quota_refresh_event" in row ? row.paddle_quota_refresh_event : undefined;
    return [{ workspace, paddleEvent: typeof paddleEvent === "string" ? paddleEvent : undefined }];
  });
}

function workspaceCursor(cursor: string | undefined): StringRecordId | undefined {
  if (!cursor) return undefined;
  const parsed = new StringRecordId(cursor);
  if (!parsed.toString().startsWith("workspace:")) {
    throw new TypeError("lifecycle sweep cursor must reference workspace");
  }
  return parsed;
}

/**
 * Finds time boundaries that do not require another provider webhook:
 * trial/cancel/paid/grace/source/item/override expiry. Each due workspace is
 * resolved again; the resolver decides whether the result is standard, grace,
 * retention, or unchanged.
 */
export class SurrealLifecycleBoundarySweepHandler
  implements SweepPageHandler
{
  constructor(
    private readonly db: LifecycleBoundaryQueryClient,
    private readonly refresher: EntitlementRefreshPort,
    private readonly clock: Readonly<{ now(): DateTime }> = {
      now: () => DateTime.now(),
    },
  ) {}

  async processPage(input: {
    cursor?: string;
    limit: number;
    fencingToken: number | bigint;
  }): Promise<SweepPageResult> {
    const now = this.clock.now();
    const result = await this.db.query(
      `
        LET $dueSubscriptions = SELECT VALUE id
          FROM quota_subscription
          WHERE (
            status = "trialing"
            AND trial_end != NONE
            AND trial_end <= $now
          ) OR (
            status = "past_due"
            AND grace_until != NONE
            AND grace_until <= $now
          ) OR (
            status INSIDE ["paused", "canceled", "expired"]
            AND (
              (paid_through != NONE AND paid_through <= $now)
              OR (
                paid_through = NONE
                AND current_period_end != NONE
                AND current_period_end <= $now
              )
              OR (
                paid_through = NONE
                AND current_period_end = NONE
                AND cancel_at != NONE
                AND cancel_at <= $now
              )
              OR (
                paid_through = NONE
                AND current_period_end = NONE
                AND cancel_at = NONE
                AND expires_at != NONE
                AND expires_at <= $now
              )
              OR (
                paid_through = NONE
                AND current_period_end = NONE
                AND cancel_at = NONE
                AND expires_at = NONE
                AND canceled_at != NONE
                AND canceled_at <= $now
              )
            )
          ) OR (
            status = "active"
            AND (
              (cancel_at != NONE AND cancel_at <= $now)
              OR (expires_at != NONE AND expires_at <= $now)
              OR (
                cancel_at_period_end = true
                AND current_period_end != NONE
                AND current_period_end <= $now
              )
            )
          );
        LET $dueItemIds = SELECT VALUE id
          FROM quota_subscription_item
          WHERE status = "active"
            AND (
              subscription IN $dueSubscriptions
              OR (
                effective_until != NONE
                AND effective_until <= $now
              )
            );
        LET $dueItemWorkspaces = SELECT VALUE workspace
          FROM quota_subscription_item
          WHERE id IN $dueItemIds;
        LET $dueHostedCycleWorkspaces = SELECT VALUE active_workspace
          FROM quota_subscription_item
          WHERE active_workspace != NONE
            AND effective_from <= $now AND effective_until > $now
            AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"]
            AND subscription.status = "active" AND subscription.current_period_end > $now
            AND (active_workspace.workspace_hosted_ai_cycle_until = NONE OR active_workspace.workspace_hosted_ai_cycle_until <= $now);
        LET $dueOverrideIds = SELECT VALUE id
          FROM quota_override_revision
          WHERE expires_at != NONE AND expires_at <= $now;
        LET $dueOverrideWorkspaces = SELECT VALUE workspace
          FROM workspace_quota_override
          WHERE active_revision IN $dueOverrideIds;
        SELECT id, paddle_quota_refresh_event
          FROM workspace
          WHERE ($cursor = NONE OR id > $cursor)
            AND (
              paddle_quota_refresh_event != NONE
              OR id IN $dueHostedCycleWorkspaces
              OR
              (
                id IN $dueItemWorkspaces
                AND (
                  desired_entitlement = NONE
                  OR desired_entitlement IN (
                    SELECT VALUE id
                    FROM resource_entitlement
                    WHERE subscription_item IN $dueItemIds
                  )
                )
              )
              OR (
                id IN $dueOverrideWorkspaces
                AND (
                  desired_entitlement = NONE
                  OR desired_entitlement IN (
                    SELECT VALUE id
                    FROM resource_entitlement
                    WHERE override_revision IN $dueOverrideIds
                  )
                )
              )
            )
          ORDER BY id ASC
          LIMIT $limit;
      `,
      {
        now,
        cursor: workspaceCursor(input.cursor),
        limit: input.limit,
      },
    );
    const workspaces = dueWorkspaces(result);
    let processed = 0;
    let failed = 0;
    for (const { workspace, paddleEvent } of workspaces) {
      try {
        const result = await this.refresher.refreshWorkspace({
          workspace,
          at: now,
          operationKind: paddleEvent ? "provider_update" : "source_expiry",
          actorKind: paddleEvent ? "provider" : "system",
          correlationId: paddleEvent ??
            `quota-boundary:${input.fencingToken.toString()}:${workspace.toString()}`,
          causationId: paddleEvent ??
            `control-plane-sweep:${input.fencingToken.toString()}:${workspace.toString()}:${now.toString()}`,
        });
        if (result.hostedAiCycleUntil) {
          await this.db.query(`UPDATE $workspace SET workspace_hosted_ai_cycle_until = $until
            WHERE paddle_quota_refresh_event = $paddleEvent RETURN NONE;`, {
            workspace, paddleEvent, until: new DateTime(result.hostedAiCycleUntil),
          });
        }
        if (paddleEvent) {
          // 较新的 Paddle 通知可能已在刷新期间提交，保留它的刷新标记。
          await this.db.query(`UPDATE $workspace UNSET paddle_quota_refresh_event
            WHERE paddle_quota_refresh_event = $paddleEvent RETURN NONE;`, { workspace, paddleEvent });
        }
        processed += 1;
      } catch {
        failed += 1;
      }
    }
    const last = workspaces.at(-1)?.workspace;
    return Object.freeze({
      nextCursor: last?.toString(),
      completed: workspaces.length < input.limit,
      processed,
      failed,
    });
  }
}
