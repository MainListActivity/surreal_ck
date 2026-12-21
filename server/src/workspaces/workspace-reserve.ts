import { withProvisioningGate } from "./provisioning-write-gate";
import { inventoryReporter, reportBackupVisibility } from "./backup-activity";
import { refillPriority } from "./refill-priority";
import { WORKSPACE_TEMPLATE_VERSION as version, loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { z } from "zod";
import { withRootDatabaseSessions } from "../db/root-connection";
import { env } from "../env";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import type { CreateWorkspaceClient, CreateWorkspaceSessionFactory } from "./create-workspace";
import { installReserveTemplate, waitForDefinedIndexes } from "./reserve-template";

/** 备用池目标与低水位是发布契约，调整前需经过容量评估。 */
export const RESERVE_LIMIT = 5;
export const RESERVE_LOW_WATERMARK = 2;
export const RESERVE_RETRY_INTERVAL_MS = 15_000;
export const reserveEnabled = () => env.NODE_ENV === "production" && env.DEPLOYMENT_MODE === "saas"
  && env.WORKSPACE_RESERVE_ENABLED === "on";

const identifier = /^ws_[a-f0-9]{12}$/u;
const entry = z.object({
  db_name: z.string().regex(identifier), marker: z.string().regex(/^reserve-[a-f0-9-]{36}$/u),
  physical_id: z.number().int(), version: z.number().int(), ready: z.boolean(),
});
export type Reserve = z.infer<typeof entry>;
type Db = CreateWorkspaceClient;

const candidateSql = `SELECT * FROM workspace_reserve WHERE ready AND version = $version LIMIT ${RESERVE_LIMIT};`;

/** 只有降到低水位才开启连续补池，补到目标后关闭本轮补池。 */
export function shouldRefillReserve(count: number, refillActive: boolean) {
  return (refillActive || count <= RESERVE_LOW_WATERMARK) && count < RESERVE_LIMIT;
}

export async function reservationSnapshot(system: Db, slug: string, subject: string, dbName: string) {
  // 同一次往返读取候选、幂等记录、测试标记和备用名称。认领事务内仍重新验证物理身份。
  const result = await system.query(`
    SELECT * FROM workspace WHERE slug = $slug LIMIT 1;
    SELECT expires_at, origin FROM test_subject WHERE subject = $subject LIMIT 1;
    SELECT VALUE id FROM workspace WHERE db_name = $dbName LIMIT 1;
    ${candidateSql}
  `, { version, slug, subject, dbName });
  if (!Array.isArray(result) || result.length !== 4 || !result.every(Array.isArray)) throw new Error("invalid reservation snapshot");
  return { existing: [result[0]], testSubjects: [result[1]], conflicts: [result[2]], slots: parseCandidates([result[3]]) };
}

export async function candidates(system: Db) {
  return parseCandidates(await system.query(candidateSql, { version }));
}

function parseCandidates(result: unknown) {
  const [rows] = z.tuple([z.array(z.unknown())]).parse(result);
  return rows.flatMap(raw => {
    const parsed = entry.safeParse(raw);
    return parsed.success && parsed.data.ready && parsed.data.version === version ? [parsed.data] : [];
  });
}

// 与工作区预留共用事务；物理归属、库内完成标记、版本和入口均在删登记前复核。
export function claimReserveSql(name: string) {
  if (!identifier.test(name)) throw new Error("invalid reserve name");
  return `
    LET $physical = $catalog.databases[WHERE name = $dbName][0];
    IF $physical = NONE OR $physical.id != $physicalId OR $physical.comment != $marker {
      THROW "reserve-unavailable";
    };
    LET $claimed = (DELETE workspace_reserve WHERE ready AND db_name = $dbName
      AND physical_id = $physicalId AND marker = $marker AND version = $poolVersion RETURN BEFORE);
    IF array::len($claimed) != 1 { THROW "reserve-unavailable"; };
    USE DB ${name};
    LET $info = (INFO FOR DB STRUCTURE);
    IF array::len($info.accesses) != 0 OR array::len($info.apis) != 0 OR array::len($info.users) != 0
      OR array::len((SELECT VALUE id FROM user LIMIT 1)) != 0
      OR (SELECT VALUE version FROM ONLY schema_version:current) != $poolVersion {
      THROW "reserve-unavailable";
    };
    LET $seal = (DELETE type::record("schema_version", $marker) WHERE version = $poolVersion RETURN BEFORE);
    IF array::len($seal) != 1 { THROW "reserve-unavailable"; };
    USE DB _system;
  `;
}

const registeredGuard = `
  LET $catalog = (INFO FOR NS STRUCTURE);
  LET $physical = $catalog.databases[WHERE name = $name][0];
  IF $physical = NONE OR $physical.comment != $marker OR $physical.id != $physicalId
    OR array::len((SELECT VALUE id FROM workspace WHERE db_name = $name LIMIT 1)) != 0 {
    THROW "reserve-ownership-lost";
  };`;

const builderGuard = `
  LET $locked = (UPDATE workspace_reserve:builder SET ready = false
    WHERE marker = $marker AND db_name = $name AND physical_id = $physicalId AND ready = false RETURN AFTER);
  IF array::len($locked) != 1 { THROW "reserve-ownership-lost"; };
  ${registeredGuard}`;

function bindings(row: Reserve) {
  return { name: row.db_name, marker: row.marker, physicalId: row.physical_id, version };
}

// 未登记或身份不一致的库只隔离，不根据名称删库；只有仍持有登记和物理身份时才能销毁。
export async function retireReserve(system: Db, row: Reserve, staleOnly = false) {
  const { db_name: name } = entry.parse(row);
  await retryAtomicConflict(() => system.query(`
    BEGIN;
    LET $removed = (DELETE workspace_reserve WHERE marker = $marker AND db_name = $name
      AND physical_id = $physicalId AND ready = $ready
      AND (!$staleOnly OR touched < time::now() - 10m) RETURN BEFORE);
    LET $physical = (INFO FOR NS STRUCTURE).databases[WHERE name = $name][0];
    IF array::len($removed) = 1 AND $physical != NONE AND $physical.comment = $marker AND $physical.id = $physicalId
      AND array::len((SELECT VALUE id FROM workspace WHERE db_name = $name LIMIT 1)) = 0 {
      REMOVE DATABASE ${name};
    };
    COMMIT;
  `, { ...bindings(row), ready: row.ready, staleOnly }));
}

export async function runReserveWriteWithYield<T>(
  yieldToForeground: () => Promise<void>,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
  options: { maxAttempts?: number; maxYields?: number; timeoutMs?: number } = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 6;
  const maxYields = options.maxYields ?? 12;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let conflictAttempts = 0;
  let yieldCount = 0;
  let activeElapsedMs = 0;
  for (;;) {
    await yieldToForeground();
    signal?.throwIfAborted();
    const started = performance.now();
    try {
      return await work();
    } catch (error) {
      activeElapsedMs += Math.max(0, performance.now() - started);
      if (!isAtomicConflict(error)) throw error;
      if (refillPriority.busy) {
        if (yieldCount >= maxYields) throw error;
        yieldCount += 1;
        continue;
      }
      conflictAttempts += 1;
      if (conflictAttempts >= maxAttempts || activeElapsedMs >= timeoutMs) throw error;
      const remainingMs = timeoutMs - activeElapsedMs;
      const waitMs = Math.min(remainingMs, Math.min(500, 10 * 2 ** (conflictAttempts - 1)) * (0.5 + Math.random()));
      const sleepStarted = performance.now();
      await Bun.sleep(waitMs);
      activeElapsedMs += Math.max(0, performance.now() - sleepStarted);
    }
  }
}

export async function buildOneReserve(get: CreateWorkspaceSessionFactory, namespace: string, signal?: AbortSignal) {
  if (refillPriority.busy || signal?.aborted) return;
  const system = await get("_system", namespace);
  const name = "ws_" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const marker = "reserve-" + crypto.randomUUID();
  const start = performance.now();
  // 所有构建者竞争同一个固定记录。建库、物理身份和建库租约同时提交。
  try {
    await system.query(`
      BEGIN;
      IF record::exists(workspace_reserve:builder)
        OR array::len((SELECT VALUE id FROM workspace_reserve)) >= ${RESERVE_LIMIT}
        OR (INFO FOR NS STRUCTURE).databases[WHERE name = $name][0] != NONE
        OR array::len((SELECT VALUE id FROM workspace WHERE db_name = $name LIMIT 1)) != 0 {
        THROW "reserve-busy";
      };
      DEFINE DATABASE ${name} COMMENT $marker;
      LET $physical = (INFO FOR NS STRUCTURE).databases[WHERE name = $name][0];
      IF $physical.comment != $marker { THROW "reserve-ownership-lost"; };
      CREATE ONLY workspace_reserve:builder CONTENT {
        db_name: $name, physical_id: $physical.id, marker: $marker, version: $version, ready: false
      };
      COMMIT;
    `, { name, marker, version });
  } catch (error) {
    if (isAtomicConflict(error) || String(error).includes("reserve-busy")) return;
    throw error;
  }
  const [rows] = z.tuple([z.array(entry)]).parse(await system.query(
    "SELECT * FROM workspace_reserve:builder WHERE marker = $marker;", { marker }));
  const row = rows[0];
  if (!row) throw new Error("reserve lease missing");
  console.info("[reserve] refill started", { dbName: name, version });
  try {
    const db = await get(name, namespace);
    const scripts = await loadTemplateScripts();
    let pausedMs = 0;
    const yieldToForeground = async () => {
      if (!refillPriority.busy) return;
      const wait = await refillPriority.wait(signal, async () => {
        await system.query(`BEGIN; ${builderGuard} COMMIT;`, bindings(row));
        await checkReserveHealth(system);
      });
      pausedMs += wait;
      console.info("[reserve] refill resumed", { dbName: name, pausedMs: wait });
    };
    const counts = await installReserveTemplate(db, scripts, async (body, n) => {
      await runReserveWriteWithYield(yieldToForeground, signal, async () => {
        await withProvisioningGate(system, "batch", async () => {
          await db.query(`
            BEGIN;
            USE DB _system;
            ${builderGuard}
            USE DB ${name};
            UPSERT schema_version:current CONTENT { version: $n, applied_at: time::now() };
            ${body}
            COMMIT;
          `, { ...bindings(row), n });
          await waitForDefinedIndexes(db, body);
        });
      });
    }, yieldToForeground);
    signal?.throwIfAborted();
    await runReserveWriteWithYield(yieldToForeground, signal, () => system.query(`
      BEGIN;
      ${builderGuard}
      USE DB ${name};
      IF (SELECT VALUE version FROM ONLY schema_version:current) != $version { THROW "reserve-version"; };
      CREATE type::record("schema_version", $marker) SET version = $version, applied_at = time::now();
      USE DB _system;
      DELETE workspace_reserve:builder;
      CREATE workspace_reserve CONTENT {
        db_name: $name, physical_id: $physicalId, marker: $marker, version: $version, ready: true
      };
      UPDATE workspace_reserve_monitor:pool SET empty_since = NONE, alerted = false;
      COMMIT;
    `, bindings(row)));
    console.info("[reserve] ready", { dbName: name, version, ...counts, pausedMs, ms: Math.round(performance.now() - start) });
    return name;
  } catch (error) {
    try {
      await retireReserve(system, row);
    } catch (cleanupError) {
      if (!signal || signal.aborted) throw cleanupError;
      // 暂停期间旧会话可能失效。只重新清理原在建登记，绝不重放建库事务。
      await withRootDatabaseSessions(async fresh => retireReserve(await fresh("_system", namespace), row));
    }
    throw error;
  }
}

// 已恢复的库可能只有库名和物理注释相符。缺失完成标记时只撤销登记，保留现场。
export async function quarantineReserve(system: Db, row: Reserve) {
  await system.query(`DELETE workspace_reserve WHERE ready AND marker = $marker
    AND db_name = $name AND physical_id = $physicalId AND version = $version;`, bindings(row));
}

export async function reconcileReserves(system: Db) {
  const [all, catalog, assigned] = z.tuple([
    z.array(entry.extend({ stale: z.boolean() })),
    z.object({ databases: z.array(z.object({ name: z.string(), id: z.number(), comment: z.string().nullish() })) }),
    z.array(z.string()),
  ]).parse(await system.query(`
    SELECT *, touched < time::now() - 10m AS stale FROM workspace_reserve;
    INFO FOR NS STRUCTURE;
    SELECT VALUE db_name FROM workspace WHERE string::starts_with(provisioning_database_marker ?? "", "reserve-");
  `));
  const owned = new Set(assigned);
  for (const physical of catalog.databases) {
    if (physical.comment?.startsWith("reserve-") && !owned.has(physical.name)
      && !all.some(row => row.db_name === physical.name && row.marker === physical.comment && row.physical_id === physical.id)) {
      console.warn("[reserve] unregistered database quarantined", { dbName: physical.name });
    }
  }
  for (const row of all) {
    if (refillPriority.busy) return;
    const matches = catalog.databases.some(d => d.name === row.db_name && d.id === row.physical_id && d.comment === row.marker);
    if (!matches || owned.has(row.db_name) || (row.ready && row.version < version) || (!row.ready && row.stale)) {
      await retireReserve(system, row, !row.ready && row.stale && matches);
    } else if (row.ready && row.version === version) {
      await system.query(`
        BEGIN;
        USE DB ${row.db_name};
        LET $sealed = (SELECT VALUE version FROM ONLY type::record("schema_version", $marker));
        LET $current = (SELECT VALUE version FROM ONLY schema_version:current);
        USE DB _system;
        IF $current != $version OR $sealed != $version {
          DELETE workspace_reserve WHERE ready AND marker = $marker AND db_name = $name
            AND physical_id = $physicalId AND version = $version;
        };
        COMMIT;
      `, bindings(row));
    }
  }
}

const reportInventory = inventoryReporter(count => console.info("[reserve] inventory", { count, version }));

export async function checkReserveHealth(system: Db, send = deliverCompanyOpsAlert) {
  const [count, monitor] = z.tuple([z.number(), z.array(z.object({ due: z.boolean() }))]).parse(await system.query(`
    RETURN array::len((SELECT VALUE id FROM workspace_reserve WHERE ready AND version = $version));
    SELECT empty_since != NONE AND empty_since <= time::now() - 30m AND !alerted AS due FROM workspace_reserve_monitor:pool;
  `, { version }));
  reportInventory(count);
  if (!count) {
    await system.query("UPDATE workspace_reserve_monitor:pool SET empty_since = time::now() WHERE empty_since = NONE;");
    if (monitor[0]?.due) {
      await send({ key: "workspace-reserve-empty", severity: "warning", title: "工作区备用池已连续为空 30 分钟", detail: { count, threshold: 30 } });
      await system.query("UPDATE workspace_reserve_monitor:pool SET alerted = true WHERE empty_since <= time::now() - 30m;");
    }
  }
  return count;
}

export const REFILL_FAILURE_ALERT_INTERVAL_MS = 30 * 60_000;

export class RefillFailureNotifier {
  private active = false;
  private lastAlertAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly send = deliverCompanyOpsAlert) {}

  async failure(error: unknown, now = Date.now()) {
    const errorName = error instanceof Error ? error.name : "unknown";
    console.error("[reserve] refill failed", { error: errorName, retryInMs: RESERVE_RETRY_INTERVAL_MS });
    if (this.active && now - this.lastAlertAt < REFILL_FAILURE_ALERT_INTERVAL_MS) return;
    this.active = true;
    this.lastAlertAt = now;
    await this.send({
      key: "workspace-reserve-refill-failed",
      severity: "critical",
      title: "工作区备用池补充失败，将自动重试",
      detail: { error: errorName, retryInMs: RESERVE_RETRY_INTERVAL_MS },
    });
  }

  async recovered(now = Date.now()) {
    if (!this.active) return;
    this.active = false;
    this.lastAlertAt = now;
    await this.send({
      key: "workspace-reserve-refill-recovered",
      severity: "info",
      title: "工作区备用池补充已恢复",
      detail: { retryInMs: RESERVE_RETRY_INTERVAL_MS },
    });
  }
}

export function startReserveWorker() {
  reportBackupVisibility();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 目标从 3 提到 5 后，首次启动必须把旧池补到新目标；之后才由低水位触发。
  let refillActive = true;
  const failureNotifier = new RefillFailureNotifier();
  const tick = async () => {
    try {
      let built = false;
      await withRootDatabaseSessions(async get => {
        const system = await get("_system", env.SURREAL_NS);
        if (!refillPriority.busy) await reconcileReserves(system);
        const count = await checkReserveHealth(system);
        if (count <= RESERVE_LOW_WATERMARK) refillActive = true;
        if (count >= RESERVE_LIMIT) refillActive = false;
        if (shouldRefillReserve(count, refillActive) && !refillPriority.busy && !controller.signal.aborted) {
          built = Boolean(await buildOneReserve(get, env.SURREAL_NS, controller.signal));
        }
      });
      if (built) {
        try {
          await failureNotifier.recovered();
        } catch (alertError) {
          console.error("[reserve] refill recovery alert failed", {
            error: alertError instanceof Error ? alertError.name : "unknown",
          });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (isAtomicConflict(error)) {
          console.warn("[reserve] refill deferred on conflict", { retryInMs: RESERVE_RETRY_INTERVAL_MS });
        } else {
          try {
            await failureNotifier.failure(error);
          } catch (alertError) {
            // 告警出口故障不能阻断下一轮自动重试；公司告警出口本身另行排查。
            console.error("[reserve] refill failure alert failed", {
              error: alertError instanceof Error ? alertError.name : "unknown",
            });
          }
        }
      }
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(tick, RESERVE_RETRY_INTERVAL_MS);
    }
  };
  void tick();
  return { stop() { controller.abort(); clearTimeout(timer); } };
}
