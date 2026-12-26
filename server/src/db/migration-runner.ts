import {
  loadTemplateScripts,
  type WorkspaceTemplateScript,
} from "@surreal-ck/shared/workspace-template";
import {
  LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
  selectContinuousEligibleMigrations,
  type WorkspaceQuotaMigrationState,
} from "@surreal-ck/shared/workspace-migration-manifest";
import { NATIVE_QUOTA_EXPECTED_CONTRACT } from "@surreal-ck/shared/native-quota";
import { BoundExcluded, NotFoundError, RecordId, RecordIdRange } from "surrealdb";
import { env } from "../env";
import { retryAtomicConflict } from "./atomic-conflict-retry";
import { dateTimeTimestamp } from "./surreal-values";
import { createRootSessionSource } from "./root-connection";
import { closeRootSessionBounded } from "./root-session-pool";
import {
  materializeWorkspaceMigrationSql,
  PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION,
  WORKSPACE_WRITE_STATE_MIGRATION_VERSION,
} from "./workspace-migration-execution";
import { ensureCurrentResourceLibrary } from "./resource-library-repair";
import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";
import {
  alertUpgradeHeld, alertUpgradeReleased, holdWorkspaceUpgrade, isWorkspaceUpgradeFault, releaseWorkspaceUpgrade,
  UPGRADE_HOLD_LIMIT, upgradeHoldSupported, type UpgradeHoldTarget,
} from "../workspaces/upgrade-hold";

export type MigrationClient = {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

export type MigrateAllWorkspacesOptions = {
  namespace?: string;
  loadScripts?: () => Promise<WorkspaceTemplateScript[]>;
  engineCapabilities?: readonly string[];
  now?: Date;
  readinessOnly?: boolean;
  /** 单个工作区失败时让它转为只读并继续；关闭时任何失败都停止启动。 */
  holdFailures?: boolean;
  /** 后台重试：只处理已暂停、且本版脚本不低于其目标版本的工作区；仍失败就保持暂停。 */
  retryHeld?: boolean;
};

export type WorkspaceMigrationOutcome = {
  dbName: string;
  fromVersion: number;
  toVersion: number;
  blockedVersion?: number;
  blockedReason?: string;
};

export type MigrateAllWorkspacesResult = {
  total: number;
  migrated: WorkspaceMigrationOutcome[];
  /** 本次升级失败、已转为只读的工作区。 */
  held: string[];
};

const SYSTEM_DATABASE = "_system";
const RESOURCE_LIBRARY_MIGRATION_VERSION = 8;
const WORKSPACE_UPGRADE_HOLD_MIGRATION_VERSION = 117;
const RESOURCE_LIBRARY_PROBE = "SELECT * FROM ONLY workspace_embedding_profile:default;";
const RESOURCE_LIBRARY_TABLE = "workspace_embedding_profile";
const CURRENT_USER_FUNCTION_MIGRATION_VERSION = 9;
const RESOURCE_LIBRARY_IDENTITY_MIGRATION_VERSION = 22;
const RESOURCE_LIBRARY_IDENTITY_PROBE = "INFO FOR TABLE research_session;";

type WorkspaceMigrationRow = {
  id?: unknown;
  db_name?: unknown;
  status?: unknown;
  hosted_purge_started_at?: unknown;
  test_origin?: unknown;
  quota_migration_state?: unknown;
  legacy_cleanup_after?: unknown;
  upgrade_hold?: unknown;
};

function readVersionResult(result: unknown): number {
  const firstResult = Array.isArray(result) ? result[0] : undefined;
  const firstRow = Array.isArray(firstResult) ? firstResult[0] : undefined;
  const version = typeof firstRow === "object" && firstRow !== null
    ? Reflect.get(firstRow, "version")
    : undefined;
  return typeof version === "number" ? version : 0;
}

function readWorkspaceRows(result: unknown): WorkspaceMigrationRow[] {
  const rows = Array.isArray(result) ? result[0] : undefined;
  if (!Array.isArray(rows)) return [];
  return rows as WorkspaceMigrationRow[];
}

async function countWorkspaceRows(db: MigrationClient): Promise<number> {
  const result = await db.query("SELECT VALUE count() FROM workspace GROUP ALL;");
  const rows = Array.isArray(result) ? result[0] : undefined;
  if (!Array.isArray(rows) || rows.length > 1) throw new Error("cannot count workspace rows");
  const count: unknown = rows.length === 0 ? 0 : rows[0];
  if (!((typeof count === "number" && Number.isSafeInteger(count)) || typeof count === "bigint") || count < 0) {
    throw new Error("invalid workspace row count");
  }
  const numeric = Number(count);
  if (!Number.isSafeInteger(numeric)) throw new Error("invalid workspace row count");
  return numeric;
}

async function* scanWorkspaceRows(db: MigrationClient, pageSize = 16): AsyncGenerator<WorkspaceMigrationRow[]> {
  let range = new RecordIdRange("workspace", undefined, undefined);
  for (;;) {
    const page = readWorkspaceRows(await db.query(
      `SELECT id, db_name, status, upgrade_hold, hosted_purge_started_at, test_origin, quota_migration_state, legacy_cleanup_after
        FROM $range LIMIT ${pageSize};`,
      { range },
    ));
    yield page;
    if (page.length < pageSize) return;
    const last = page.at(-1)?.id;
    if (!(last instanceof RecordId) || last.table.name !== "workspace") {
      throw new Error("invalid pagination cursor for workspace");
    }
    const next = new RecordIdRange("workspace", new BoundExcluded(last.id), undefined);
    if (next.equals(range)) throw new Error("pagination did not advance for workspace");
    range = next;
  }
}

function readQuotaMigrationState(value: unknown): WorkspaceQuotaMigrationState {
  if (
    value === "not_started"
    || value === "native_applied"
    || value === "native_policy_active"
    || value === "native_verified"
    || value === "cleanup_done"
  ) {
    return value;
  }
  return "not_started";
}

async function readCurrentVersion(db: MigrationClient): Promise<number> {
  try {
    return readVersionResult(await db.query("SELECT version FROM schema_version:current;"));
  } catch (cause) {
    if ((cause instanceof NotFoundError && cause.tableName === "schema_version")
      || (cause instanceof Error && cause.message === "The table 'schema_version' does not exist")) {
      return 0;
    }
    throw cause;
  }
}

async function readWorkspaceRemoval(db: MigrationClient, workspace: unknown, dbName: string) {
  const result = await db.query("SELECT id FROM $workspace;", { workspace });
  const rows = Array.isArray(result) ? result[0] : undefined;
  if (!Array.isArray(rows)) throw new Error("cannot re-read workspace row");
  if (rows.length === 0) return "workspace row no longer exists";

  const catalog = await db.query("INFO FOR NS;");
  const info = Array.isArray(catalog) ? catalog[0] : undefined;
  const databases = typeof info === "object" && info !== null ? Reflect.get(info, "databases") : undefined;
  if (!databases || typeof databases !== "object" || Array.isArray(databases)) {
    throw new Error("SurrealDB database catalog is unavailable");
  }
  return Object.hasOwn(databases, dbName) ? undefined : "workspace database no longer exists";
}

async function replayResourceLibraryMigration(
  db: MigrationClient,
  script: WorkspaceTemplateScript,
  workspaceVersion: number,
): Promise<void> {
  const sql = await materializeWorkspaceMigrationSql(db, script);
  const guarded = workspaceVersion >= WORKSPACE_WRITE_STATE_MIGRATION_VERSION
    ? sql.replace(/^(\s*FOR (?:create|update|delete)(?:, (?:create|update|delete))* WHERE )(.+?)([,;])$/gm,
        "$1fn::workspace_writes_allowed() AND ($2)$3")
    : sql;
  await db.query(`BEGIN TRANSACTION;\n${guarded}\nCOMMIT TRANSACTION;`);
}

async function repairResourceLibrarySchemaDrift(
  db: MigrationClient,
  scripts: readonly WorkspaceTemplateScript[],
  currentVersion: number,
  resourceTableMissing: boolean,
): Promise<boolean> {
  if (currentVersion < RESOURCE_LIBRARY_MIGRATION_VERSION || !resourceTableMissing) return false;

  const resourceLibrary = scripts.find(
    (script) => script.version === RESOURCE_LIBRARY_MIGRATION_VERSION,
  );
  if (!resourceLibrary) {
    throw new Error("resource library repair migration is unavailable");
  }
  await replayResourceLibraryMigration(db, resourceLibrary, currentVersion);
  return true;
}

type StartupMigrationProbe = {
  version: number;
  probed: boolean;
  resourceTableMissing: boolean;
  resourceIdentityDefinition: string | null;
};

function readCombinedVersion(result: unknown): number {
  const statements = Array.isArray(result) ? result : [];
  return readVersionResult([statements[0]]);
}

async function readStartupMigrationProbe(db: MigrationClient): Promise<StartupMigrationProbe> {
  try {
    const result = await db.query(`SELECT version FROM schema_version:current;
${RESOURCE_LIBRARY_PROBE}
${RESOURCE_LIBRARY_IDENTITY_PROBE}`);
    const statements = Array.isArray(result) ? result : [];
    return {
      version: readCombinedVersion(result),
      probed: true,
      resourceTableMissing: false,
      resourceIdentityDefinition: readInfoFieldDefinition([statements[2]], "created_by"),
    };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const version = message.includes("schema_version") && message.includes("does not exist")
      ? 0
      : await readCurrentVersion(db);
    if (version < RESOURCE_LIBRARY_MIGRATION_VERSION) {
      return { version, probed: false, resourceTableMissing: false, resourceIdentityDefinition: null };
    }
    if (message.includes(RESOURCE_LIBRARY_TABLE) && message.includes("does not exist")) {
      return { version, probed: false, resourceTableMissing: true, resourceIdentityDefinition: null };
    }
    throw cause;
  }
}

function readInfoFieldDefinition(result: unknown, field: string): string | null {
  const info = Array.isArray(result) ? result[0] : undefined;
  const fields = typeof info === "object" && info !== null ? Reflect.get(info, "fields") : undefined;
  const definition = typeof fields === "object" && fields !== null ? Reflect.get(fields, field) : undefined;
  return typeof definition === "string" ? definition : null;
}

async function repairResourceLibraryIdentity(
  db: MigrationClient,
  scripts: readonly WorkspaceTemplateScript[],
  effectiveVersion: number,
  probedDefinition?: string | null,
): Promise<boolean> {
  if (effectiveVersion < CURRENT_USER_FUNCTION_MIGRATION_VERSION) return false;
  const definition = probedDefinition !== undefined
    ? probedDefinition
    : readInfoFieldDefinition(
      await db.query(RESOURCE_LIBRARY_IDENTITY_PROBE),
      "created_by",
    );
  if (definition?.includes("fn::current_user()")) return false;

  const identityRepair = scripts.find(
    (script) => script.version === RESOURCE_LIBRARY_IDENTITY_MIGRATION_VERSION,
  );
  if (!identityRepair) {
    throw new Error("resource library identity repair migration is unavailable");
  }
  await replayResourceLibraryMigration(db, identityRepair, effectiveVersion);
  return true;
}

export async function migrateAllWorkspaces(
  client?: MigrationClient,
  options: MigrateAllWorkspacesOptions = {},
): Promise<MigrateAllWorkspacesResult> {
  if (!client) {
    // 通过受保护的 root session 切换库，避免 USE 隐式重建已删除的工作区库。
    const session = await createRootSessionSource().newSession();
    try {
      return await migrateAllWorkspaces(session, options);
    } finally {
      await closeRootSessionBounded(session);
    }
  }

  // 按查询重试冲突；模板脚本可从未提交版本检查点重放，不回放已完成的版本。
  const db: MigrationClient = {
    use: (scope) => retryAtomicConflict(() => client.use(scope)),
    query: (sql, params) => retryAtomicConflict(() => client.query(sql, params)),
  };
  const namespace = options.namespace ?? env.SURREAL_NS;
  const loadScripts = options.loadScripts
    ?? (() => loadTemplateScripts({ oidcJwksUrl: env.OIDC_JWKS_URL }));
  const engineCapabilities = options.engineCapabilities ?? [
    NATIVE_QUOTA_EXPECTED_CONTRACT.capabilityName,
  ];
  const nowMs = (options.now ?? new Date()).getTime();

  await db.use({ namespace, database: SYSTEM_DATABASE });
  const totalWorkspaces = await countWorkspaceRows(db);
  if (totalWorkspaces === 0) {
    return { total: 0, migrated: [], held: [] };
  }

  const scripts = await loadScripts();
  const migrated: WorkspaceMigrationOutcome[] = [];
  const holdFailures = options.holdFailures ?? upgradeHoldSupported();
  const holdGuard = scripts.find((script) => script.version === WORKSPACE_UPGRADE_HOLD_MIGRATION_VERSION);
  const failures: Array<{ target: UpgradeHoldTarget; fresh: boolean; alert: () => unknown }> = [];

  for await (const workspacePage of scanWorkspaceRows(db)) {
    for (const row of workspacePage) {
      const dbName = typeof row.db_name === "string" ? row.db_name : null;
      if (!dbName) continue;

      // 开通 saga 会自行将模板迁移到最新可用版本后再激活；清理流程先标记再删库。
      if (row.status === "provisioning" || row.status === "provisioning_error"
        || row.hosted_purge_started_at != null || row.test_origin === "test-teardown") {
        console.info("[migration]", `${dbName}: skipped workspace provisioning or purge`);
        continue;
      }
      const alreadyHeld = row.upgrade_hold != null;
      if (options.readinessOnly && alreadyHeld) continue;
      // 发布交接期间旧后端仍在运行：它的脚本较旧，不能替新版解除暂停。
      if (options.retryHeld && !(Number(Reflect.get(Object(row.upgrade_hold), "target")) <= scripts.at(-1)!.version)) continue;
      const target = { workspace: row.id, database: dbName, namespace };
      let version = 0;

      try {
        await db.use({ namespace, database: dbName });
        const startupProbe = await readStartupMigrationProbe(db);
        const fromVersion = startupProbe.version;
        version = fromVersion;
        const pending = scripts.filter((script) => script.version > fromVersion);
        const selection = selectContinuousEligibleMigrations(pending, {
          engineCapabilities,
          quotaMigrationState: readQuotaMigrationState(row.quota_migration_state),
          legacyCleanupEligible:
            dateTimeTimestamp(row.legacy_cleanup_after) > 0
            && dateTimeTimestamp(row.legacy_cleanup_after) <= nowMs,
        });
        if (options.readinessOnly) {
          if (selection.eligible.length > 0 || startupProbe.resourceTableMissing ||
              (fromVersion >= CURRENT_USER_FUNCTION_MIGRATION_VERSION &&
                !startupProbe.resourceIdentityDefinition?.includes("fn::current_user()"))) {
            throw new Error(`Workspace schema is not ready: ${dbName} at version ${fromVersion}`);
          }
          if (fromVersion >= PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION) {
            await ensureCurrentResourceLibrary(db, scripts, true);
          }
          continue;
        }
        if (fromVersion >= PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION) {
          await ensureCurrentResourceLibrary(db, scripts, false);
        }
        const repairedResourceLibrary = fromVersion < PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION && await repairResourceLibrarySchemaDrift(
          db,
          scripts,
          fromVersion,
          startupProbe.resourceTableMissing,
        );
        if (repairedResourceLibrary) {
          console.info("[migration]", `${dbName}: repaired missing resource library schema`);
        }

        for (const script of selection.eligible) {
          await db.query(await materializeWorkspaceMigrationSql(db, script));
          if (script.version === WORKSPACE_WRITE_STATE_MIGRATION_VERSION) {
            await db.use({ namespace, database: SYSTEM_DATABASE });
            await db.query(`BEGIN TRANSACTION;
              ${workspaceWriteStateProjectionSql("(SELECT VALUE id FROM ONLY workspace WHERE db_name = $database LIMIT 1)")}
              COMMIT TRANSACTION;`, { database: dbName });
            await db.use({ namespace, database: dbName });
          }
          await db.query(
            "UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };",
            { version: script.version },
          );
          version = script.version;

          // After successful legacy cleanup, advance control-plane state.
          if (script.version === LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION) {
            await db.use({ namespace, database: SYSTEM_DATABASE });
            await db.query(
              `
                UPDATE $workspace SET
                  quota_migration_state = "cleanup_done",
                  last_migration_version = $version,
                  last_migration_error = NONE,
                  last_migration_at = time::now(),
                  updated_at = time::now();
              `,
              { workspace: row.id, version: script.version },
            );
            await db.use({ namespace, database: dbName });
          }
        }

        const toVersion = selection.eligible.at(-1)?.version ?? fromVersion;
        const reuseStartupIdentityProbe = selection.eligible.length === 0
          && !repairedResourceLibrary
          && startupProbe.probed;
        const repairedResourceIdentity = toVersion < PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION && await repairResourceLibraryIdentity(
          db,
          scripts,
          toVersion,
          reuseStartupIdentityProbe ? startupProbe.resourceIdentityDefinition : undefined,
        );
        if (fromVersion < PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION && toVersion >= PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION) {
          await ensureCurrentResourceLibrary(db, scripts, false);
        }
        if (repairedResourceIdentity) {
          console.info("[migration]", `${dbName}: repaired resource library user attribution`);
        }
        await db.use({ namespace, database: SYSTEM_DATABASE });
        await db.query(
          `
            UPDATE $workspace SET
              last_migration_version = $version,
              last_migration_error = NONE,
              last_migration_at = time::now(),
              updated_at = time::now();
          `,
          {
            workspace: row.id,
            version: selection.eligible.length > 0 ? toVersion : fromVersion,
          },
        );

        if (alreadyHeld) {
          await releaseWorkspaceUpgrade(db, target);
          console.info("[migration]", `${dbName}: upgrade hold released`);
          void alertUpgradeReleased(dbName, toVersion);
        }

        if (selection.eligible.length > 0 || selection.blocked) {
          migrated.push({
            dbName,
            fromVersion,
            toVersion: selection.eligible.length > 0 ? toVersion : fromVersion,
            blockedVersion: selection.blocked?.version,
            blockedReason: selection.blocked?.eligibility.reason,
          });
          if (selection.eligible.length > 0) {
            console.info("[migration]", `${dbName}: ${fromVersion} → ${toVersion}`);
          }
          if (selection.blocked) {
            console.info(
              "[migration]",
              `${dbName}: blocked at v${selection.blocked.version} (${selection.blocked.eligibility.reason}); version not advanced past gate`,
            );
          }
        }
      } catch (cause) {
        if (options.readinessOnly) throw cause;
        const message = cause instanceof Error ? cause.message : String(cause);
        try {
          await db.use({ namespace, database: SYSTEM_DATABASE });
          const removal = await readWorkspaceRemoval(db, row.id, dbName).catch(() => undefined);
          if (removal) {
            console.info("[migration]", `${dbName}: skipped migration (${removal})`);
            continue;
          }
          await db.query(
            `
              UPDATE $workspace SET
                last_migration_error = $error,
                last_migration_at = time::now(),
                updated_at = time::now();
            `,
            { workspace: row.id, error: message },
          );
        } catch {
          // ignore secondary writeback failure
        }

        if (options.retryHeld && isWorkspaceUpgradeFault(cause)) {
          // 已经只读且成员已断开过，不再重复断开。
          failures.push({ target, fresh: false, alert: () => undefined });
          await db.use({ namespace, database: SYSTEM_DATABASE });
          console.warn("[migration]", `${dbName}: upgrade retry failed; still held read-only`, { message });
          continue;
        }

        if (holdFailures && holdGuard && isWorkspaceUpgradeFault(cause)) {
          const targetVersion = scripts.at(-1)!.version;
          const reason = cause instanceof Error ? cause.name : "unknown";
          failures.push({ target, fresh: !alreadyHeld, alert: () => alertUpgradeHeld(dbName, version, targetVersion, reason) });
          if (failures.length < UPGRADE_HOLD_LIMIT) {
            try {
              await holdWorkspaceUpgrade(db, target, { version, target: targetVersion, reason }, holdGuard.sql);
            } catch (holdCause) {
              // 锁不住写入就不能带病继续：撤掉标记，按整体失败处理。
              if (!alreadyHeld) await releaseWorkspaceUpgrade(db, target).catch(() => undefined);
              throw new Error(`workspace ${dbName} failed to migrate and could not be held read-only`, { cause: holdCause });
            }
            console.error("[migration]", `${dbName} failed at version ${version}; held read-only`, { message });
            continue;
          }
        }
        // 停止启动时旧版本继续服务，不能留下本次刚转为只读的工作区。
        for (const failure of failures) {
          if (!failure.fresh || failure.target.database === dbName) continue;
          await releaseWorkspaceUpgrade(db, failure.target).catch((error: unknown) => {
            console.error("[migration]", `${failure.target.database}: upgrade hold could not be released`, {
              message: error instanceof Error ? error.message : String(error),
            });
          });
        }

        const progress = `${migrated.length}/${totalWorkspaces}`;
        console.error("[migration]", `${dbName} failed after ${progress} migrated; aborting startup`);
        throw new Error(
          `workspace migration failed on ${dbName} (${progress} migrated before failure)`,
          { cause },
        );
      }
    }
    // 大批短命迁移响应对象不等到下次分配压力才回收；按页收束启动峰值。
    Bun.gc(true);
  }

  // 整轮没有中止才报告：中止时标记已撤回，由发布失败本身告警。
  for (const failure of failures) if (failure.fresh) failure.alert();
  return { total: totalWorkspaces, migrated, held: failures.map(({ target }) => target.database) };
}
