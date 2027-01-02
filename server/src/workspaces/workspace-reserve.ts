import { withProvisioningGate } from "./provisioning-write-gate";
import { backupStatus, inventoryReporter, reportBackupVisibility } from "./backup-activity";
import { refillPriority } from "./refill-priority";
import { WORKSPACE_TEMPLATE_VERSION as version, loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { z } from "zod";
import { withRootDatabaseSessions } from "../db/root-connection";
import { env } from "../env";
import { ReserveAlerts } from "./reserve-alerts";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import type { CreateWorkspaceClient, CreateWorkspaceSessionFactory } from "./create-workspace";
import { installReserveTemplate, waitForDefinedIndexes } from "./reserve-template";

/** 备用池目标与低水位是发布契约，调整前需经过容量评估。 */
export const RESERVE_LIMIT = 10;
export const RESERVE_LOW_WATERMARK = 8;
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

// 126 是已验证可从封存检查点续跑的基线。发布只改变新建目标，旧库存随认领逐个升级。
// 旧进程不能认领或检查新版本的封印；真正分配仍由认领事务复核版本与物理身份。
const minimumReserveVersion = 126;
const usable = `ready AND version >= ${minimumReserveVersion} AND version <= $version`;
const candidateSql = `SELECT * FROM workspace_reserve WHERE ${usable} ORDER BY version DESC LIMIT ${RESERVE_LIMIT};`;

/** 只有降到低水位才开启连续补池，补到目标后关闭本轮补池。 */
export function shouldRefillReserve(count: number, refillActive: boolean) {
  return (refillActive || count <= RESERVE_LOW_WATERMARK) && count < RESERVE_LIMIT;
}

// 同进程的并发申请错开首选库，冲突时仍尝试完整清单，归属只由认领事务决定。
let nextSlot = 0;

export async function reservationSnapshot(system: Db, slug: string, subject: string, dbName: string) {
  // 同一次往返读取候选、幂等记录、测试标记和备用名称。认领事务内仍重新验证物理身份。
  const result = await system.query(`
    SELECT * FROM workspace WHERE slug = $slug LIMIT 1;
    SELECT expires_at, origin FROM test_subject WHERE subject = $subject LIMIT 1;
    SELECT VALUE id FROM workspace WHERE db_name = $dbName LIMIT 1;
    ${candidateSql}
  `, { version, slug, subject, dbName });
  if (!Array.isArray(result) || result.length !== 4 || !result.every(Array.isArray)) throw new Error("invalid reservation snapshot");
  const slots = parseCandidates([result[3]]);
  if (slots.length > 1) {
    const offset = nextSlot % slots.length;
    nextSlot = (offset + 1) % slots.length;
    slots.push(...slots.splice(0, offset));
  }
  return { existing: [result[0]], testSubjects: [result[1]], conflicts: [result[2]], slots };
}

export async function candidates(system: Db) {
  return parseCandidates(await system.query(candidateSql, { version }));
}

function parseCandidates(result: unknown) {
  const [rows] = z.tuple([z.array(z.unknown())]).parse(result);
  return rows.flatMap(raw => {
    const parsed = entry.safeParse(raw);
    return parsed.success && parsed.data.ready && parsed.data.version >= minimumReserveVersion && parsed.data.version <= version ? [parsed.data] : [];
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
    WHERE marker = $marker AND db_name = $name AND physical_id = $physicalId AND version = $version AND ready = false RETURN AFTER);
  IF array::len($locked) != 1 { THROW "reserve-ownership-lost"; };
  ${registeredGuard}`;

function bindings(row: Reserve) {
  return { name: row.db_name, marker: row.marker, physicalId: row.physical_id, version: row.version };
}

// 未登记或身份不一致的库只隔离，不根据名称删库；只有仍持有登记和物理身份时才能销毁。
export async function retireReserve(system: Db, row: Reserve, staleOnly = false) {
  const { db_name: name } = entry.parse(row);
  await retryAtomicConflict(() => system.query(`
    BEGIN;
    LET $removed = (DELETE workspace_reserve WHERE marker = $marker AND db_name = $name
      AND physical_id = $physicalId AND version = $version AND ready = $ready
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

export async function buildOneReserve(get: CreateWorkspaceSessionFactory, namespace: string, signal?: AbortSignal, alerts?: ReserveAlerts) {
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
    if (isAtomicConflict(error)) {
      alerts?.observe("conflict", true);
      return;
    }
    if (String(error).includes("reserve-busy")) return;
    throw error;
  }
  return completeBuilder(get, namespace, system, marker, start, 0, signal, alerts);
}

// 满池时一次只借一个位置，失败后先补足再动下一个。和前台竞争同一条登记，
// 无论谁先提交，另一方都不能再改这个库。中断沿用 builder 的租约及过期回收。
export async function upgradeOneReserve(get: CreateWorkspaceSessionFactory, namespace: string, signal?: AbortSignal, alerts?: ReserveAlerts) {
  if (refillPriority.busy || signal?.aborted) return;
  const system = await get("_system", namespace);
  const slot = (await candidates(system)).find(row => row.version < version);
  if (!slot) return;
  const start = performance.now();
  const name = slot.db_name;
  try {
    await system.query(`
      BEGIN;
      IF record::exists(workspace_reserve:builder)
        OR array::len((SELECT VALUE id FROM workspace_reserve WHERE ${usable})) < 2 {
        THROW "reserve-busy";
      };
      LET $catalog = (INFO FOR NS STRUCTURE);
      IF array::len((SELECT VALUE id FROM workspace WHERE db_name = $name LIMIT 1)) != 0 {
        THROW "reserve-ownership-lost";
      };
      ${claimReserveSql(name)}
      CREATE ONLY workspace_reserve:builder CONTENT {
        db_name: $name, physical_id: $physicalId, marker: $marker, version: $version, ready: false
      };
      COMMIT;
    `,
    { ...bindings(slot), version, dbName: name, poolVersion: slot.version });
  } catch (error) {
    if (isAtomicConflict(error) || /reserve-busy|reserve-unavailable/u.test(String(error))) return;
    throw error;
  }
  return completeBuilder(get, namespace, system, slot.marker, start, slot.version, signal, alerts);
}

async function completeBuilder(get: CreateWorkspaceSessionFactory, namespace: string, system: Db,
  marker: string, start: number, fromVersion: number, signal?: AbortSignal, alerts?: ReserveAlerts) {
  const [rows] = z.tuple([z.array(entry)]).parse(await system.query(
    "SELECT * FROM workspace_reserve:builder WHERE marker = $marker AND version = $version;", { marker, version }));
  const row = rows[0];
  if (!row) throw new Error("reserve lease missing");
  const name = row.db_name;
  console.info("[reserve] refill started", { dbName: name, fromVersion, version });
  try {
    const db = await get(name, namespace);
    const scripts = await loadTemplateScripts();
    let pausedMs = 0;
    const yieldToForeground = async () => {
      if (!refillPriority.busy) return;
      const wait = await refillPriority.wait(signal, async () => {
        await system.query(`BEGIN; ${builderGuard} COMMIT;`, bindings(row));
        await checkReserveHealth(system, alerts);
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
    }, yieldToForeground, { fromVersion });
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
      UPDATE workspace_reserve_monitor:pool SET empty_since = NONE, alerted = false, generation += 1;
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

// 新旧进程短暂共存时保留高版本库存。仅正式补池进程连续观察到回退后，
// 才允许在容量被占满时逐个换回；重启、出现更新版本均重新等待。
export class ReserveRollback {
  private highest = 0;
  private since = 0;

  constructor(private readonly clock = () => performance.now()) {}

  async reconcile(system: Db, rows: Reserve[]) {
    const newer = rows.filter(row => row.ready && row.version > version);
    const highest = Math.max(0, ...newer.map(row => row.version));
    if (!highest || highest > this.highest) {
      this.since = this.clock();
      if (highest) console.warn("[reserve] newer inventory detected", { version, highest });
    }
    this.highest = highest;
    if (!highest || this.clock() - this.since < 10 * 60_000 || rows.length < RESERVE_LIMIT
      || rows.some(row => !row.ready) || refillPriority.busy) return;
    const slot = newer[0]!;
    const name = slot.db_name;
    // 与认领竞争同一条记录。再次核实库内无人、无入口、封印完整且未分配。
    await system.query(`
      BEGIN;
      IF record::exists(workspace_reserve:builder)
        OR array::len((SELECT VALUE id FROM workspace_reserve WHERE ready)) < ${RESERVE_LIMIT}
        OR array::len((SELECT VALUE id FROM workspace WHERE db_name = $name LIMIT 1)) != 0 {
        THROW "reserve-busy";
      };
      LET $catalog = (INFO FOR NS STRUCTURE);
      ${claimReserveSql(name)}
      REMOVE DATABASE ${name};
      COMMIT;
    `, { ...bindings(slot), dbName: name, poolVersion: slot.version });
    console.info("[reserve] retired newer reserve", { version, previous: slot.version });
    return true;
  }
}

export async function reconcileReserves(system: Db, alerts?: ReserveAlerts, rollback?: ReserveRollback) {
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
  let unregistered = false;
  for (const physical of catalog.databases) {
    if (physical.comment?.startsWith("reserve-") && !owned.has(physical.name)
      && !all.some(row => row.db_name === physical.name && row.marker === physical.comment && row.physical_id === physical.id)) {
      unregistered = true;
      console.warn("[reserve] unregistered database quarantined", { dbName: physical.name });
    }
  }
  alerts?.observe("unregistered", unregistered);
  for (const row of all) {
    if (refillPriority.busy) return;
    const matches = catalog.databases.some(d => d.name === row.db_name && d.id === row.physical_id && d.comment === row.marker);
    if (!matches || owned.has(row.db_name) || (row.ready && row.version < minimumReserveVersion) || (!row.ready && row.stale)) {
      await retireReserve(system, row, !row.ready && row.stale && matches);
    } else if (row.ready && row.version <= version) {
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
  return rollback?.reconcile(system, all);
}

const reportInventory = inventoryReporter(count => console.info("[reserve] inventory", { count, version }));

export async function checkReserveHealth(system: Db, alerts?: ReserveAlerts, confirm = confirmEmpty) {
  const [count, monitor] = z.tuple([z.number(), z.array(z.object({ due: z.boolean(), generation: z.number() }))]).parse(await system.query(`
    RETURN array::len((SELECT VALUE id FROM workspace_reserve WHERE ${usable}));
    SELECT generation, empty_since != NONE AND empty_since <= time::now() - 30m AND !alerted AS due FROM workspace_reserve_monitor:pool;
  `, { version }));
  reportInventory(count);
  if (!count) {
    await system.query("UPDATE workspace_reserve_monitor:pool SET empty_since = time::now() WHERE empty_since = NONE;");
    const snapshot = monitor[0];
    if (snapshot?.due) alerts?.empty(() => confirm(snapshot.generation));
  }
  return count;
}

// 投递时原巡检会话可能已关闭。只确认观察到的那一次空池。
export async function acknowledgeEmpty(system: Db, generation: number) {
  await system.query(`UPDATE workspace_reserve_monitor:pool SET alerted = true
    WHERE generation = $generation AND empty_since <= time::now() - 30m;`, { generation });
}

async function confirmEmpty(generation: number) {
  await withRootDatabaseSessions(async get => {
    const system = await get("_system", env.SURREAL_NS);
    await acknowledgeEmpty(system, generation);
  });
}

export function startReserveWorker() {
  reportBackupVisibility();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 目标提高后，首次启动必须把旧池补到新目标；之后才由低水位触发。
  let refillActive = true;
  const alerts = new ReserveAlerts();
  const rollback = new ReserveRollback();
  // 即使补池在等备份目录消失或没有下一次建库，也独立观察并补投。
  const monitor = () => {
    alerts.observe("backup", backupStatus() === undefined);
    void alerts.flush();
  };
  monitor();
  const delivery = setInterval(monitor, RESERVE_RETRY_INTERVAL_MS);
  const tick = async () => {
    let built = false;
    try {
      await withRootDatabaseSessions(async get => {
        const system = await get("_system", env.SURREAL_NS);
        if (await reconcileReserves(system, alerts, rollback)) refillActive = true;
        const count = await checkReserveHealth(system, alerts);
        if (count <= RESERVE_LOW_WATERMARK) refillActive = true;
        if (count >= RESERVE_LIMIT) refillActive = false;
        if (shouldRefillReserve(count, refillActive) && !refillPriority.busy && !controller.signal.aborted) {
          built = Boolean(await buildOneReserve(get, env.SURREAL_NS, controller.signal, alerts));
        } else if (count >= RESERVE_LIMIT) {
          refillActive = true;
          built = Boolean(await upgradeOneReserve(get, env.SURREAL_NS, controller.signal, alerts));
          refillActive = built;
        }
      });
      if (built || !refillActive) {
        alerts.observe("conflict", false);
        alerts.recovered();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (isAtomicConflict(error)) {
          alerts.observe("conflict", true);
          console.warn("[reserve] refill deferred on conflict", { retryInMs: RESERVE_RETRY_INTERVAL_MS });
        } else {
          alerts.observe("conflict", false);
          console.error("[reserve] refill failed", {
            error: error instanceof Error ? error.name : "unknown", retryInMs: RESERVE_RETRY_INTERVAL_MS,
          });
          alerts.failure(error);
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        void alerts.flush();
        // 建成后立即重查库存，直到补足。让行、冲突和失败仍保留原退避。
        timer = setTimeout(tick, built ? 0 : RESERVE_RETRY_INTERVAL_MS);
      }
    }
  };
  void tick();
  return { stop() { controller.abort(); clearTimeout(timer); clearInterval(delivery); } };
}
