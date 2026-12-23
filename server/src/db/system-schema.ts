import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NotFoundError } from "surrealdb";
import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";
import { env } from "../env";
import { retryAtomicConflict } from "./atomic-conflict-retry";
import {
  annotateMigrationError,
  runMigrationSqlWithConflictRetry,
} from "./migration-sql-retry";
import { getRootConnection } from "./root-connection";
import { writeMigrationCheckpoint } from "./migration-checkpoint";
import {
  applyPaddleCheckoutMigration, PADDLE_CHECKOUT_MIGRATION_NAME,
  runPaddleCheckoutMigrationStep, type PaddleCheckoutMigrationStep,
} from "./paddle-checkout-migration";

export type SystemSchemaClient = {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

export type EnsureSystemSchemaOptions = {
  migrationsDir?: string;
  namespace?: string;
  readinessOnly?: boolean;
  /** 启动迁移租约持有者；迁移检查点据此拒绝已经交出租约的旧进程写入。 */
  leaseOwner?: string;
  onPaddleCheckoutMigrationStep?: (step: PaddleCheckoutMigrationStep) => void;
};

export type EnsureSystemSchemaResult = {
  fromVersion: number;
  toVersion: number;
  appliedVersions: number[];
};

type MigrationFile = {
  version: number;
  name: string;
  path: string;
};

const SYSTEM_DATABASE = "_system";
const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../../shared/sql/system", import.meta.url));

function readVersionResult(result: unknown): number {
  const firstResult = Array.isArray(result) ? result[0] : undefined;
  const firstRow = Array.isArray(firstResult) ? firstResult[0] : undefined;
  const version = typeof firstRow === "object" && firstRow !== null ? Reflect.get(firstRow, "version") : undefined;
  return typeof version === "number" ? version : 0;
}

async function readCurrentVersion(db: SystemSchemaClient): Promise<number> {
  try {
    return readVersionResult(await db.query("SELECT version FROM _system_schema_version:current;"));
  } catch (error) {
    // The database reports the exact missing version table on first boot. A failed
    // connection or another missing resource is not evidence of version zero.
    if (error instanceof NotFoundError && error.tableName === "_system_schema_version") return 0;
    throw error;
  }
}

async function loadMigrations(migrationsDir: string): Promise<MigrationFile[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });

  return entries
    .filter((entry) => entry.isFile() && /^\d{3}-.+\.surql$/.test(entry.name))
    .map((entry) => ({
      version: Number(entry.name.slice(0, 3)),
      name: entry.name,
      path: join(migrationsDir, entry.name),
    }))
    .sort((left, right) => left.version - right.version);
}

export async function ensureSystemSchema(
  db: SystemSchemaClient = getRootConnection(),
  options: EnsureSystemSchemaOptions = {},
): Promise<EnsureSystemSchemaResult> {
  const namespace = options.namespace ?? env.SURREAL_NS;
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const migrations = await loadMigrations(migrationsDir);
  // 仓库默认目录的连续性由 shared 发布门禁独立断言；测试环境仍可执行其他 schema 回归。
  if (env.NODE_ENV !== "test" || options.migrationsDir !== undefined) {
    for (const [index, migration] of migrations.entries()) {
      if (migration.version !== index + 1) {
        throw new Error(`System migration order is invalid: expected version ${index + 1} before ${migration.name}`);
      }
    }
  }

  if (!options.readinessOnly) await db.query(`DEFINE DATABASE IF NOT EXISTS ${SYSTEM_DATABASE};`);
  await db.use({ namespace, database: SYSTEM_DATABASE });

  const fromVersion = await readCurrentVersion(db);
  const pendingMigrations = migrations.filter((migration) => migration.version > fromVersion);
  if (options.readinessOnly && pendingMigrations.length) {
    throw new Error(`System schema is not ready (version ${fromVersion})`);
  }
  const appliedVersions: number[] = [];
  for (const migration of pendingMigrations) {
    const sql = await readFile(migration.path, "utf8");
    const checkoutCutover = migration.name === PADDLE_CHECKOUT_MIGRATION_NAME;
    if (checkoutCutover) await applyPaddleCheckoutMigration(db, sql, options.onPaddleCheckoutMigrationStep);
    else await runMigrationSqlWithConflictRetry(db, sql, migration.version);
    if (migration.name === "100-trial-write-state.surql") {
      // Recompute each deadline inside its own transaction before checkpointing.
      const result = await retryAtomicConflict(() => db.query(`
        SELECT VALUE id FROM workspace WHERE status INSIDE ["active", "archived"]
          AND id NOT IN (SELECT VALUE workspace FROM quota_subscription_item WHERE fn::is_hosted_workspace_item(id))
          AND id IN (SELECT VALUE workspace FROM quota_subscription_item WHERE subscription.source = "manual"
            AND (subscription.trial_end != NONE OR product_plan_revision.plan.plan_key = "pro_trial"
              OR plan_revision.template_kind = "trial"));
      `));
      if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("Invalid trial projection targets");
      for (const workspace of result[0]) {
        try {
          await retryAtomicConflict(() =>
            db.query(`BEGIN; ${workspaceWriteStateProjectionSql("$workspace")} COMMIT;`, { workspace }));
        } catch (error) {
          annotateMigrationError(error, migration.version, 0);
        }
      }
    }
    const checkpoint = () => writeMigrationCheckpoint(db, {
      target: "_system", database: SYSTEM_DATABASE, version: migration.version,
      leaseOwner: options.leaseOwner, readCurrentVersion: () => readCurrentVersion(db),
    });
    if (checkoutCutover) await runPaddleCheckoutMigrationStep("checkpoint-102", checkpoint, options.onPaddleCheckoutMigrationStep);
    else {
      try {
        await retryAtomicConflict(checkpoint);
      } catch (error) {
        annotateMigrationError(error, migration.version, 0);
      }
    }
    appliedVersions.push(migration.version);
    console.info("[system-schema] applied migration", { version: migration.version, name: migration.name });
  }

  return {
    fromVersion,
    toVersion: migrations.at(-1)?.version ?? fromVersion,
    appliedVersions,
  };
}
