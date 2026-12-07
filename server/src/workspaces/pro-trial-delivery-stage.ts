import { AtomicConflictTimeout, isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { withDeadline } from "../db/operation-deadline";
import { RootSessionOpenTimeout } from "../db/root-session-pool";
import type { ProvisioningBudget } from "./provisioning-budget";

const DELIVERY_TIMEOUTS = {
  "scope-gate": 20_000,
  "refresh-subscription-driven": 30_000,
  "workspace-session": 12_000,
  "ai-rate-card": 20_000,
  "allowance-sync": 30_000,
  "current-snapshot": 20_000,
  "content-session": 12_000,
  "content-catalog-targets": 60_000,
  "content-projection": 60_000,
  "system-session": 12_000,
  "system-validation": 20_000,
  activation: 30_000,
} as const;

export type TrialDeliveryStage = keyof typeof DELIVERY_TIMEOUTS;
type DeliveryContext = { claim: string; dbName: string };

const SAFE_CAUSE_MESSAGES = new Set([
  "content catalog targets unavailable",
  "content catalog exceeds safe target bound",
  "content catalog has no public pointer",
  "content projection unavailable",
  "trial-expired",
  "trial-product-not-ready",
  "trial-rate-readback-failed",
  "trial-allowance-readback-failed",
  "trial-snapshot-mismatch",
  "trial-content-license-not-ready",
  "trial-content-readback-failed",
  "trial-provisioning-fence-lost",
  "trial-billing-authority-revoked",
]);

function stageFailureCause(cause: unknown) {
  if (!(cause instanceof Error)) return { name: "NonError", message: "[redacted]" };
  // SurrealDB errors can interpolate bound values; only known static app messages are safe.
  const message = SAFE_CAUSE_MESSAGES.has(cause.message) ? cause.message : "[redacted]";
  return { name: cause.constructor.name, message: message.slice(0, 300) };
}

export class TrialDeliveryStageError extends Error {
  readonly code: string;

  constructor(readonly stage: TrialDeliveryStage, readonly outcome: "timeout" | "failed", cause?: unknown) {
    super(`trial-delivery-${stage}-${outcome}`, { cause });
    this.code = this.message;
  }
}

export async function runTrialDeliveryStage<T>(
  context: DeliveryContext,
  stage: TrialDeliveryStage,
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = DELIVERY_TIMEOUTS[stage],
  budget?: ProvisioningBudget,
): Promise<T> {
  timeoutMs = Math.min(timeoutMs, budget?.remaining() ?? Infinity);
  const started = performance.now();
  const fields = { ...context, stage, timeoutMs };
  console.info("[pro-trial] delivery stage started", fields);
  let outcome = "ok";
  let failureCause: ReturnType<typeof stageFailureCause> | undefined;
  try {
    return await withDeadline(timeoutMs, new TrialDeliveryStageError(stage, "timeout"), run);
  } catch (cause) {
    if (isAtomicConflict(cause)) {
      outcome = "failed";
      failureCause = stageFailureCause(cause);
      throw cause;
    }
    const error = cause instanceof TrialDeliveryStageError ? cause
      : new TrialDeliveryStageError(stage, cause instanceof AtomicConflictTimeout || cause instanceof RootSessionOpenTimeout ? "timeout" : "failed", cause);
    outcome = error.outcome;
    if (outcome === "failed") failureCause = stageFailureCause(cause);
    throw error;
  } finally {
    console.info("[pro-trial] delivery stage ended", {
      ...fields, outcome, elapsedMs: Math.round(performance.now() - started),
      ...(failureCause ? { cause: failureCause } : {}),
    });
  }
}

type TrialQueryClient = { query(sql: string, vars?: Record<string, unknown>): PromiseLike<unknown> };

export function trialStageQuery(client: TrialQueryClient, signal: AbortSignal, retry = false, budget?: ProvisioningBudget) {
  return {
    budget,
    async query(sql: string, vars?: Record<string, unknown>): Promise<unknown> {
      const run = async () => {
        signal.throwIfAborted();
        budget?.remaining();
        const result = client.query(sql, vars);
        if ("signal" in result && typeof result.signal === "function") return await result.signal(signal);
        return await result;
      };
      return retry ? retryAtomicConflict(run, undefined, undefined, budget?.remaining()) : run();
    },
  };
}
