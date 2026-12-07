import { Table, type Surreal, type SurrealSession } from "surrealdb";
import { withDeadline } from "../../src/db/operation-deadline";
import { createRootSessionSource, getRootConnection } from "../../src/db/root-connection";
import { env } from "../../src/env";
import {
  CLAIMS_RISK_EMPLOYEE_ID,
  claimsRiskEnabled,
  dispatchClaimsRiskReminder,
  registerClaimsRiskHandler,
  shanghaiDateKey,
} from "./claims-risk-dispatcher";
import { getEmployeeTriggerRuntime, listActiveWorkspaceDatabases } from "./employee-service";
import { readEmployeeReconcileTimes, type EmployeeTriggerRuntime, type TriggerSession } from "./employee-trigger-runtime";
import { findOfficeReconcileCandidates, reconcileOfficeEmployee } from "./office-trigger-adapter";
import { registerProjectManagerHandlers } from "./project-manager";

type Wake = { employee?: unknown; kind?: "employee" | "triggers" | "claims" };
type Watch = { root: TriggerSession; alive(): boolean; close(): Promise<void> };

type Pending = {
  office: "all" | Set<string>;
  triggers: boolean;
  claims: boolean;
};

type Workspace = {
  watch?: Watch;
  attachAt: number;
  retryAt: number;
  pending: Pending;
  triggerTimes: Map<string, number>;
  claimsEnabled: boolean;
  claimsDate?: string;
};

const catalogIntervalMs = 60_000;
const retryMs = 60_000;
// 12-03 事故：LIVE 注册会竞争配额写栅栏。启动及重连时最多每 2 秒注册一条。
const attachIntervalMs = 2_000;

function fullRead(): Pending {
  return { office: "all", triggers: true, claims: true };
}

function onWake(pending: Pending, wake: Wake): void {
  if (wake.kind === "claims") {
    pending.claims = true;
    return;
  }
  if (wake.kind === "triggers" || wake.kind === "employee") pending.triggers = true;
  if (wake.kind === "triggers") return;
  if (wake.employee == null) pending.office = "all";
  else {
    const employeeId = String(wake.employee);
    if (pending.office !== "all") pending.office.add(employeeId);
    if (wake.kind === "employee" && employeeId === CLAIMS_RISK_EMPLOYEE_ID) pending.claims = true;
  }
}

/** root 连接只订阅调度信号。调用方通过断流后的快照补齐断开期间的工作。 */
export async function watchWorkspaceReconcile(root: SurrealSession, wake: (event: Wake) => void): Promise<Watch> {
  const live = await root.live<Wake>(new Table("office_reconcile_wake"));
  let listening = true;
  void (async () => {
    try {
      for await (const event of live) {
        if (!listening || event.action === "KILLED") break;
        if (event.action !== "DELETE") wake(event.value);
      }
    } catch {
      // 迭代器中断与服务端 KILL 走同一补读路径。
    } finally {
      listening = false;
    }
  })();
  return {
    root,
    alive: () => listening && live.isAlive,
    async close() {
      listening = false;
      await withDeadline(1_000, new Error("employee-live-close-timeout"), () => live.kill()).catch(() => undefined);
    },
  };
}

/**
 * 工作区目录每分钟刷新一次。工作区只在首次订阅、订阅中断、收到数据库变更或
 * 已知租约到期时读取。订阅先就绪再读持久化状态，补读期间到达的事件留到下一轮。
 */
export function createEmployeeReconciler<Connection>(deps: {
  runtime: Pick<EmployeeTriggerRuntime, "reconcile" | "enqueue">;
  connection: () => Connection | undefined;
  listDatabases: () => Promise<string[]>;
  watch: (connection: Connection, database: string, wake: (event: Wake) => void) => Promise<Watch>;
  concurrency?: number;
  now?: () => number;
  onError?: (phase: "catalog" | "subscribe" | "reconcile", database: string) => void;
}): { tick(): Promise<void>; stop(): Promise<void> } {
  const { runtime } = deps;
  const now = deps.now ?? Date.now;
  const concurrency = deps.concurrency ?? 4;
  const report = deps.onError ?? ((phase, database) => console.warn("[employee-reconcile] retry scheduled", { phase, database }));
  const workspaces = new Map<string, Workspace>();
  const running = new Map<string, Promise<void>>();
  let connection: Connection | undefined;
  let nextCatalogAt = -Infinity;
  let nextAttachAt = -Infinity;
  let syncing: Promise<void> | undefined;
  let stopped = false;

  async function dropWatch(workspace: Workspace): Promise<void> {
    const watch = workspace.watch;
    workspace.watch = undefined;
    await watch?.close();
  }

  async function sync() {
    const current = deps.connection();
    if (current !== connection) {
      connection = current;
      nextCatalogAt = -Infinity;
      const removing = [...workspaces.values()];
      workspaces.clear();
      await Promise.allSettled(removing.map(dropWatch));
    }
    if (current === undefined || stopped) return;
    if (now() >= nextCatalogAt) {
      nextCatalogAt = now() + catalogIntervalMs;
      try {
        const active = new Set(await deps.listDatabases());
        for (const [database, workspace] of workspaces) {
          if (active.has(database)) continue;
          workspaces.delete(database);
          await dropWatch(workspace);
        }
        for (const database of active) {
          if (!workspaces.has(database)) {
            workspaces.set(database, {
              attachAt: -Infinity, retryAt: -Infinity, pending: fullRead(),
              triggerTimes: new Map(), claimsEnabled: false,
            });
          }
        }
      } catch {
        report("catalog", "_system");
      }
    }
    if (now() < nextAttachAt || stopped || deps.connection() !== current) return;
    for (const [database, workspace] of workspaces) {
      if (workspace.attachAt > now() || workspace.watch?.alive()) continue;
      await dropWatch(workspace);
      nextAttachAt = now() + attachIntervalMs;
      try {
        // 先设全量补读，再订阅，避免覆盖注册后、补读前到达的通知。
        workspace.pending = fullRead();
        workspace.watch = await deps.watch(current, database, (wake) => onWake(workspace.pending, wake));
        workspace.retryAt = -Infinity;
      } catch {
        workspace.attachAt = now() + retryMs;
        report("subscribe", database);
      }
      break;
    }
  }

  async function reconcile(database: string, workspace: Workspace, watch: Watch, checkDate: string) {
    const pending = workspace.pending;
    workspace.pending = { office: new Set(), triggers: false, claims: false };
    const current = () => !stopped && workspace.watch === watch && watch.alive();
    try {
      if (pending.claims) {
        workspace.claimsEnabled = await claimsRiskEnabled(watch.root);
        pending.claims = false;
      }
      if (pending.triggers || [...workspace.triggerTimes.values()].some((at) => at <= now())) {
        // 到期前再读权威状态，续租或已收尾的触发无需开员工会话。
        workspace.triggerTimes = await readEmployeeReconcileTimes(watch.root);
        pending.triggers = false;
      }
      const officeCandidates = new Set(
        pending.office === "all" || pending.office.size > 0
          ? await findOfficeReconcileCandidates(watch.root, database, pending.office === "all" ? undefined : pending.office)
          : [],
      );
      pending.office = officeCandidates;
      const due = new Set([...workspace.triggerTimes].filter(([, at]) => at <= now()).map(([employeeId]) => employeeId));
      let failed = false;
      for (const employeeId of new Set([...officeCandidates, ...due])) {
        if (!current()) return;
        const target = { database, employeeId };
        try {
          if (officeCandidates.has(employeeId)) {
            const result = await reconcileOfficeEmployee(runtime, target);
            if (!result.deliveries || result.deliveries.some((delivery) => !delivery.triggerId)) {
              failed = true;
            } else {
              officeCandidates.delete(employeeId);
            }
          } else {
            await runtime.reconcile(target);
          }
        } catch {
          failed = true;
        }
        if (due.has(employeeId)) workspace.triggerTimes.set(employeeId, now() + retryMs);
      }
      if (current() && workspace.claimsEnabled && workspace.claimsDate !== checkDate) {
        const result = await dispatchClaimsRiskReminder(runtime, watch.root, database, checkDate);
        if (!result.triggerId) throw new Error("claims-trigger-not-persisted");
        workspace.claimsDate = checkDate;
      }
      if (failed) throw new Error("employee-reconcile-incomplete");
    } catch {
      if (!current()) return;
      if (pending.office === "all") workspace.pending.office = "all";
      else if (workspace.pending.office !== "all") {
        for (const employeeId of pending.office) workspace.pending.office.add(employeeId);
      }
      workspace.pending.claims ||= pending.claims;
      workspace.pending.triggers ||= pending.triggers;
      workspace.retryAt = now() + retryMs;
      report("reconcile", database);
    }
  }

  return {
    async tick() {
      if (stopped) return;
      syncing ??= sync().finally(() => { syncing = undefined; });
      await syncing;
      if (stopped || deps.connection() !== connection) return;
      const at = now();
      const checkDate = shanghaiDateKey(new Date(at));
      const batch: Promise<void>[] = [];
      for (const [database, workspace] of [...workspaces]) {
        if (running.size >= concurrency) break;
        const { watch, pending } = workspace;
        if (!watch?.alive() || running.has(database) || workspace.retryAt > at) continue;
        if (
          !pending.claims && !pending.triggers && pending.office !== "all" && pending.office.size === 0
          && !(workspace.claimsEnabled && workspace.claimsDate !== checkDate)
          && ![...workspace.triggerTimes.values()].some((dueAt) => dueAt <= at)
        ) continue;
        // 批内每库只执行一个任务，轮转避免频繁有工作的库占满并发。
        workspaces.delete(database);
        workspaces.set(database, workspace);
        const job = reconcile(database, workspace, watch, checkDate).finally(() => { running.delete(database); });
        running.set(database, job);
        batch.push(job);
      }
      await Promise.all(batch);
    },
    async stop() {
      stopped = true;
      await syncing;
      await Promise.allSettled([...workspaces.values()].map(dropWatch));
      workspaces.clear();
      await Promise.all(running.values());
    },
  };
}

export type EmployeeReconcilerHandle = { stop(): Promise<void> };

export function startEmployeeReconciler(): EmployeeReconcilerHandle {
  const runtime = getEmployeeTriggerRuntime();
  registerClaimsRiskHandler(runtime);
  registerProjectManagerHandlers(runtime);
  runtime.start();
  const reconciler = createEmployeeReconciler<Surreal>({
    runtime,
    concurrency: env.EMPLOYEE_STARTUP_RECONCILE_CONCURRENCY,
    connection() {
      try {
        const root = getRootConnection();
        return root.isConnected ? root : undefined;
      } catch {
        return undefined;
      }
    },
    listDatabases: listActiveWorkspaceDatabases,
    watch(connection, database, wake) {
      return withDeadline(10_000, new Error("employee-live-open-timeout"), async (signal) => {
        const root = await createRootSessionSource(() => connection).newSession(signal);
        const closeSession = () => withDeadline(
          1_000, new Error("employee-live-session-close-timeout"), () => root.closeSession(),
        ).catch(() => undefined);
        const onAbort = () => { void closeSession(); };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          signal.throwIfAborted();
          await root.use({ namespace: env.SURREAL_NS, database });
          const watch = await watchWorkspaceReconcile(root, wake);
          signal.throwIfAborted();
          return { ...watch, async close() { await watch.close(); await closeSession(); } };
        } catch (cause) {
          await closeSession();
          throw cause;
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      });
    },
  });
  const tick = () => {
    void reconciler.tick().catch(() => console.warn("[employee-reconcile] tick failed"));
  };
  tick();
  const timer = setInterval(tick, 1_000);
  return { stop() { clearInterval(timer); return reconciler.stop(); } };
}
