import { env } from "../../src/env";
import { getRootDatabaseSession } from "../../src/db/root-connection";
import { createCallerSession } from "../../src/ai/caller-session";
import { assertWorkspaceWritable } from "../../src/workspaces/workspace-write-access";
import { createEmployeeLifecycle, type EmployeeLifecycle } from "./employee-lifecycle";
import { createEmployeeRuntime, type EmployeeRuntime } from "./employee-runtime";
import {
  createEmployeeTriggerRuntime,
  readEmployeeReconcileTimes,
  type EmployeeRuntimeMetrics,
  type EmployeeTriggerRuntime,
} from "./employee-trigger-runtime";
import { createMastraEmployeeDriver } from "./employee-mastra-runner";
import {
  createEmployeeRuntimeSupervisor,
  type EmployeeRuntimeSupervisor,
  type EmployeeStartupProgress,
} from "./employee-supervisor";
import { registerQaProbeHandler } from "./qa-probe";

/**
 * 生产装配：进程内单例 employee runtime + 生命周期服务 + 启动监督。
 * runtime 重启后 secret 缓存为空，supervisor.start() 先 warmup 回装凭证，
 * 再有界并发恢复到期触发；startup.ts 的
 * shutdown 负责 stopEmployeeTriggerRuntime()（限时 drain+ abort）与
 * stopEmployeeRuntime()（关掉所有员工连接）。
 */

let sharedRuntime: EmployeeRuntime | null = null;

export function getEmployeeRuntime(): EmployeeRuntime {
  sharedRuntime ??= createEmployeeRuntime({
    surrealUrl: env.SURREAL_URL,
    namespace: env.SURREAL_NS,
    renewAfterMs: env.EMPLOYEE_SESSION_RENEW_AFTER_SEC * 1000,
    rootSession: (database) => getRootDatabaseSession(database),
    systemSession: () => getRootDatabaseSession("_system"),
    // D1 返工：生命周期关闭/换代次会话时同步通知 trigger runtime——丢弃
    // lane 会话缓存并中止在途窗口（pause/retire 与窗口竞态的收敛入口）。
    onSessionClosed: (database, employeeId) =>
      sharedTriggerRuntime?.invalidateSession({ database, employeeId }),
  });
  return sharedRuntime;
}

export async function warmupEmployeeRuntime(): Promise<void> {
  await getEmployeeRuntime().warmup();
}

export async function stopEmployeeRuntime(): Promise<void> {
  const runtime = sharedRuntime;
  sharedRuntime = null;
  await runtime?.stop();
}

let sharedTriggerRuntime: EmployeeTriggerRuntime | null = null;

/** 进程内单例持久化触发 runtime（VER3/VER4）：会话走 employee runtime，durable run 走 Mastra driver。 */
export function getEmployeeTriggerRuntime(): EmployeeTriggerRuntime {
  sharedTriggerRuntime ??= createEmployeeTriggerRuntime({
    assertWorkspaceWritable,
    sessions: getEmployeeRuntime(),
    driver: createMastraEmployeeDriver,
    shutdownDeadlineMs: env.EMPLOYEE_RUNTIME_SHUTDOWN_DEADLINE_MS,
    abortGraceMs: env.EMPLOYEE_SHUTDOWN_ABORT_GRACE_MS,
  });
  // qa-probe 诊断 handler 常驻共享单例：内部投递口随时可用，不依赖 dispatcher 启动顺序。
  registerQaProbeHandler(sharedTriggerRuntime);
  return sharedTriggerRuntime;
}

export async function stopEmployeeTriggerRuntime(options?: { deadlineMs?: number }): Promise<void> {
  const runtime = sharedTriggerRuntime;
  sharedTriggerRuntime = null;
  sharedSupervisor = null;
  await runtime?.stop(options);
}

// ── 启动监督与运维观测（VER06）───────────────────────────────────────────

let sharedSupervisor: EmployeeRuntimeSupervisor | null = null;

/**
 * _system workspace 索引 → 可写 active database 名。
 * 只读工作区（托管订阅失效或 retention）被排除：reconcile 的全部产出都是写，
 * 写入侧本就被 runtime 的 assertWorkspaceWritable 拒绝，订阅/补读纯属浪费；
 * 恢复可写后下一轮目录刷新重新纳入，全量补读自动补齐中断期间的工作。
 */
export async function listActiveWorkspaceDatabases(): Promise<string[]> {
  const system = await getRootDatabaseSession("_system");
  const [rows] = await system.query<[{ db_name?: unknown; write_state?: unknown; service_mode?: unknown }[]]>(
    `SELECT db_name,
       fn::hosted_workspace_write_state(id) AS write_state,
       applied_entitlement.service_mode AS service_mode
     FROM workspace WHERE status = "active";`,
  );
  return (rows ?? [])
    .filter((row) => {
      const state = row.write_state as { hosted?: unknown; read_only?: unknown } | null;
      if (state && typeof state === "object") {
        if (state.read_only === true) return false;
        if (state.hosted === true && row.service_mode === "retention") return false;
      }
      return true;
    })
    .map((row) => (typeof row.db_name === "string" ? row.db_name : ""))
    .filter(Boolean);
}

/** 启动监督先处理当前已到期的触发，未来租约由持续调度器接管。 */
async function listDueEmployeesInDatabase(database: string): Promise<string[]> {
  const root = await getRootDatabaseSession(database);
  const at = Date.now();
  const times = await readEmployeeReconcileTimes(root);
  return [...times].flatMap(([employeeId, dueAt]) => dueAt <= at ? [employeeId] : []);
}

export function getEmployeeSupervisor(): EmployeeRuntimeSupervisor {
  sharedSupervisor ??= createEmployeeRuntimeSupervisor({
    sessions: getEmployeeRuntime(),
    runtime: getEmployeeTriggerRuntime(),
    listWorkspaces: listActiveWorkspaceDatabases,
    listActiveEmployees: listDueEmployeesInDatabase,
    concurrency: env.EMPLOYEE_STARTUP_RECONCILE_CONCURRENCY,
  });
  return sharedSupervisor;
}

/**
 * 进程启动监督：回装凭证 + 分批 reconcile。失败不阻塞启动（计数与
 * lastError 留在 progress 里），调用方以 void 驱动。
 */
export async function startEmployeeSupervision(): Promise<void> {
  try {
    await getEmployeeSupervisor().start();
  } catch (cause) {
    console.warn("[office] employee supervision failed", {
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

/** 运维健康/容量快照：runtime 指标 + 启动进度；只有计数与标识符，无凭证。 */
export function employeeRuntimeHealth(): EmployeeRuntimeMetrics & {
  startup: EmployeeStartupProgress;
} {
  return {
    ...getEmployeeTriggerRuntime().metrics(),
    startup: getEmployeeSupervisor().progress(),
  };
}

/** slug → active workspace（root 只读 _system 索引）。 */
export async function resolveWorkspaceBySlug(slug: string): Promise<{ dbName: string; name?: string } | null> {
  const system = await getRootDatabaseSession("_system");
  const [rows] = await system.query<[{ db_name?: unknown; name?: unknown }[]]>(
    'SELECT db_name, name FROM workspace WHERE slug = $slug AND status = "active" LIMIT 1;',
    { slug },
  );
  const row = rows?.[0];
  if (typeof row?.db_name !== "string" || !row.db_name) return null;
  return { dbName: row.db_name, name: typeof row.name === "string" ? row.name : undefined };
}

export function createProductionEmployeeLifecycle(): EmployeeLifecycle {
  return createEmployeeLifecycle({
    resolveWorkspace: resolveWorkspaceBySlug,
    callerSession: (_database, rawToken) => createCallerSession(rawToken),
    rootSession: (database) => getRootDatabaseSession(database),
    runtime: getEmployeeRuntime(),
  });
}
