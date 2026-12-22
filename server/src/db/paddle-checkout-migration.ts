import { retryAtomicConflict } from "./atomic-conflict-retry";
import type { SystemSchemaClient } from "./system-schema";

export const PADDLE_CHECKOUT_MIGRATION_NAME = "102-paddle-workspace-checkout.surql";
export const PADDLE_CHECKOUT_MIGRATION_ATTEMPTS = 4;
const phases = ["definitions", "indexes", "helpers", "activate"] as const;
type Phase = typeof phases[number];
type Client = Pick<SystemSchemaClient, "query">;

export type PaddleCheckoutMigrationStep = {
  step: string;
  attempts: number;
  elapsedMs: number;
  outcome: "completed" | "failed";
};
type Report = (result: PaddleCheckoutMigrationStep) => void;

export async function runPaddleCheckoutMigrationStep<T>(step: string, action: () => Promise<T>, report?: Report) {
  const started = performance.now();
  let attempts = 0;
  const result = (outcome: PaddleCheckoutMigrationStep["outcome"]) => ({
    step, attempts, elapsedMs: Math.round(performance.now() - started), outcome,
  });
  let output: T;
  try {
    output = await retryAtomicConflict(() => {
      attempts++;
      return action();
    }, undefined, PADDLE_CHECKOUT_MIGRATION_ATTEMPTS);
  } catch (error) {
    const failed = result("failed");
    console.warn("[system-schema] migration 102 stage failed", failed);
    report?.(failed);
    throw error;
  }
  const completed = result("completed");
  console.info("[system-schema] migration 102 stage", completed);
  report?.(completed);
  return output;
}

type Index = { name: string; table: string; sql: string };
function splitPhases(sql: string) {
  const headers = [...sql.matchAll(/^-- migration-102-phase: ([a-z]+)$/gmu)];
  if (headers.length !== phases.length || phases.some((phase, index) => headers[index]?.[1] !== phase)) {
    throw new Error("Migration 102 requires ordered definitions, indexes, helpers and activation phases");
  }
  return Object.fromEntries(phases.map((phase, index) => [
    phase, sql.slice(headers[index]!.index! + headers[index]![0].length, headers[index + 1]?.index).trim(),
  ])) as Record<Phase, string>;
}

function indexStatements(sql: string): Index[] {
  return sql.split(";").map(sql => sql.trim()).filter(Boolean).map((sql) => {
    const match = /^DEFINE INDEX IF NOT EXISTS ([a-z_\d]+)\s+ON TABLE ([a-z_\d]+)\s+FIELDS\b/u.exec(sql);
    if (!match) throw new Error("Migration 102 uses a non-idempotent or unrecognized index definition");
    return { name: match[1]!, table: match[2]!, sql: sql + ";" };
  });
}

async function indexStatus(db: Client, index: Index) {
  const reports = await db.query(`INFO FOR INDEX ${index.name} ON TABLE ${index.table};`);
  const [status] = Array.isArray(reports) ? reports : [];
  const kind = status?.building?.status;
  if (typeof kind !== "string") throw new Error(`Missing build state for migration 102 index ${index.name}`);
  return kind;
}

async function ensureIndexReady(db: Client, index: Index, report?: Report) {
  await runPaddleCheckoutMigrationStep(`define-index:${index.name}`, () => db.query(index.sql), report);
  let repaired = false;
  const started = performance.now();
  do {
    const state = await runPaddleCheckoutMigrationStep(`read-index:${index.name}`, () => indexStatus(db, index), report);
    if (state === "ready") return;
    if (state === "error" || state === "aborted") {
      if (repaired) throw new Error(`Migration 102 index ${index.name} is ${state} after rebuilding`);
      // A restart can see committed catalog metadata for a failed build. Do not let
      // IF NOT EXISTS silently certify that generation; rebuild only this known index.
      await runPaddleCheckoutMigrationStep(`rebuild-index:${index.name}`,
        () => db.query(`REBUILD INDEX ${index.name} ON TABLE ${index.table};`), report);
      repaired = true;
    } else if (!["indexing", "started", "building", "pending", "closing"].includes(state)) {
      throw new Error(`Unexpected migration 102 index state: ${state}`);
    }
    await Bun.sleep(100);
  } while (performance.now() - started < 20_000);
  throw new Error(`Migration 102 index ${index.name} did not become ready`);
}

async function assertUniqueCheckoutIndexes(db: Client) {
  const result = await db.query("INFO FOR TABLE paddle_checkout_slot; INFO FOR TABLE paddle_checkout_attempt;");
  const [slot, attempt] = Array.isArray(result) ? result : [];
  if (!slot?.indexes?.paddle_checkout_slot_workspace?.endsWith("FIELDS workspace UNIQUE")
    || !attempt?.indexes?.paddle_checkout_attempt_transaction?.endsWith("FIELDS transaction_key UNIQUE")) {
    throw new Error("Migration 102 checkout unique indexes do not match their expected columns");
  }
}

/** All stages are idempotent; the old projection is left in place until both unique indexes are online. */
export async function applyPaddleCheckoutMigration(db: Client, sql: string, report?: Report) {
  const stage = splitPhases(sql);
  const indexes = indexStatements(stage.indexes);
  if (!indexes.some(index => index.name === "paddle_checkout_slot_workspace")
    || !indexes.some(index => index.name === "paddle_checkout_attempt_transaction")) {
    throw new Error("Migration 102 is missing a checkout uniqueness constraint");
  }
  await runPaddleCheckoutMigrationStep("definitions", () => db.query(stage.definitions), report);
  for (const index of indexes) await ensureIndexReady(db, index, report);
  await runPaddleCheckoutMigrationStep("verify-unique-indexes", () => assertUniqueCheckoutIndexes(db), report);
  await runPaddleCheckoutMigrationStep("helpers", () => db.query(stage.helpers), report);
  await runPaddleCheckoutMigrationStep("activate", () => db.query(stage.activate), report);
}
