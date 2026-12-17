import { onWorkspaceRemoval, workspaceRemoving } from "../../src/db/workspace-removal";
import { Table, type Surreal, type SurrealSession } from "surrealdb";
import { withDeadline } from "../../src/db/operation-deadline";
import { createRootSessionSource, getRootConnection, getRootDatabaseSession } from "../../src/db/root-connection";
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
  opening?: AbortController;
  attachAt: number;
  retryAt: number;
  pending: Pending;
  triggerTimes: Map<string, number>;
  claimsEnabled: boolean;
  claimsDate?: string;
  /** true= LIVE 订阅模式；false= 轮询降级（上限溢出或降级开关）。 */
  liveMode: boolean;
  /** 连续订阅失败次数，驱动指数退避。 */
  failures: number;
  /** 轮询模式下一次全量补读时间。 */
  nextPollAt: number;
};

const catalogIntervalMs = 60_000;
const retryMs = 60_000;
// 12-03 事故：LIVE 注册会竞争配额写栅栏。启动及重连时最多每 2 秒注册一条。
const attachIntervalMs = 2_000;
// 订阅失败指数退避：10s 起步翻倍，封顶 10 分钟，成功后清零。
const subscribeBackoffBaseMs = 10_000;
const subscribeBackoffCapMs = 600_000;

function subscribeBackoffMs(failures: number): number {
  return Math.min(subscribeBackoffBaseMs * 2 ** Math.max(0, failures - 1), subscribeBackoffCapMs);
}

function mergeFullRead(pending: Pending): void {
  // "all"/true 是各通道的超集，直接覆盖不丢已排队工作。
  pending.office = "all";
  pending.triggers = true;
  pending.claims = true;
}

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
  registered?: (database: string) => Promise<boolean>;
  watch: (connection: Connection, database: string, wake: (event: Wake) => void, options: { live: boolean; signal: AbortSignal }) => Promise<Watch>;
  concurrency?: number;
  /** LIVE 订阅总数上限；溢出的工作区降级为轮询。0 表示全部轮询（降级开关）。 */
  maxLiveSubscriptions?: number;
  /** 轮询模式全量补读间隔。 */
  pollIntervalMs?: number;
  now?: () => number;
  onError?: (phase: "catalog" | "subscribe" | "reconcile", database: string) => void;
}): {
  tick(): Promise<void>;
  stop(): Promise<void>;
  wake(database: string, event: Wake): void;
  stats(): { live: number; poll: number; subscribed: number };
} {
  const { runtime } = deps;
  const now = deps.now ?? Date.now;
  const concurrency = deps.concurrency ?? 4;
  const maxLive = deps.maxLiveSubscriptions ?? Number.POSITIVE_INFINITY;
  const pollIntervalMs = deps.pollIntervalMs ?? 60_000;
  let overflowWarned = false;
  const report = deps.onError ?? ((phase, database) => console.warn("[employee-reconcile] retry scheduled", { phase, database }));
  const workspaces = new Map<string, Workspace>();
  const running = new Map<string, Promise<void>>();
  let connection: Connection | undefined;
  let nextCatalogAt = -Infinity;
  let nextAttachAt = -Infinity;
  let syncing: Promise<void> | undefined;
  let stopped = false;

  async function dropWatch(workspace: Workspace): Promise<void> {
    workspace.opening?.abort();
    const watch = workspace.watch;
    workspace.watch = undefined;
    await watch?.close();
  }

  // 即使目录查询正在返回旧快照，删除也必须使该轮快照中的库失效。
  let refreshing: Set<string> | undefined;
  const unsubscribe = onWorkspaceRemoval(database => {
    refreshing?.add(database);
    const workspace = workspaces.get(database);
    if (!workspace) return;
    workspaces.delete(database);
    void dropWatch(workspace).catch(() => undefined);
  });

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
      refreshing = new Set();
      try {
        const active = new Set(await deps.listDatabases());
        for (const [database, workspace] of workspaces) {
          if (active.has(database)) continue;
          // 工作区归档/删除/转只读后从目录消失：退订并释放 LIVE。
          workspaces.delete(database);
          await dropWatch(workspace);
        }
        // 排序保证上限内外的订阅分配稳定，避免每次目录刷新互相挤占。
        const ordered = [...active].sort();
        if (ordered.length > maxLive && !overflowWarned) {
          overflowWarned = true;
          console.warn("[employee-reconcile] live subscription cap reached; overflow workspaces use polling", {
            active: ordered.length, maxLive,
          });
        }
        if (ordered.length <= maxLive) overflowWarned = false;
        const liveSet = new Set(ordered.slice(0, maxLive));
        for (const database of active) {
          if (refreshing.has(database) || workspaceRemoving(database)) continue;
          const liveMode = liveSet.has(database);
          const existing = workspaces.get(database);
          if (existing) {
            if (existing.liveMode !== liveMode) {
              // 模式翻转（上限变化或容量恢复）：重建监听，沿用全量补读。
              existing.liveMode = liveMode;
              existing.attachAt = -Infinity;
              await dropWatch(existing);
            }
            continue;
          }
          workspaces.set(database, {
            attachAt: -Infinity, retryAt: -Infinity, pending: fullRead(),
            triggerTimes: new Map(), claimsEnabled: false,
            liveMode, failures: 0, nextPollAt: now() + pollIntervalMs,
          });
        }
      } catch {
        report("catalog", "_system");
      } finally {
        refreshing = undefined;
      }
    }
    if (now() < nextAttachAt || stopped || deps.connection() !== current) return;
    for (const [database, workspace] of workspaces) {
      if (workspace.attachAt > now() || workspace.watch?.alive()) continue;
      await dropWatch(workspace);
      if (workspaces.get(database) !== workspace || stopped) continue;
      nextAttachAt = now() + attachIntervalMs;
      const opening = new AbortController();
      workspace.opening = opening;
      try {
        // 首次连接和每次重订都读登记。生产 root.use 还会在删库锁内核对物理目录。
        if (deps.registered && !await deps.registered(database)) {
          workspaces.delete(database);
          continue;
        }
        if (opening.signal.aborted || stopped) continue;
        // 先设全量补读，再订阅，避免覆盖注册后、补读前到达的通知。
        mergeFullRead(workspace.pending);
        const watch = await deps.watch(
          current, database, (wake) => onWake(workspace.pending, wake), { live: workspace.liveMode, signal: opening.signal },
        );
        if (opening.signal.aborted || stopped) {
          await watch.close();
          continue;
        }
        workspace.watch = watch;
        workspace.retryAt = -Infinity;
        workspace.failures = 0;
      } catch {
        if (opening.signal.aborted || stopped) continue;
        workspace.failures += 1;
        workspace.attachAt = now() + subscribeBackoffMs(workspace.failures);
        report("subscribe", database);
      } finally {
        workspace.opening = undefined;
      }
      break;
    }
  }

  async function reconcile(database: string, workspace: Workspace, watch: Watch, checkDate: string) {
    const pending = workspace.pending;
    workspace.pending = { office: new Set(), triggers: false, claims: false };
    const current = () => !stopped && workspace.watch === watch && watch.alive();
    try {
      if (Number.isFinite(workspace.retryAt) && deps.registered) {
        const registered = await deps.registered(database);
        if (!current()) return;
        if (!registered) {
          workspaces.delete(database);
          await dropWatch(workspace);
          return;
        }
        workspace.retryAt = -Infinity;
      }
      if (pending.claims) {
        workspace.claimsEnabled = await claimsRiskEnabled(watch.root);
        pending.claims = false;
      }
      if (!current()) return;
      if (pending.triggers || [...workspace.triggerTimes.values()].some((at) => at <= now())) {
        // 到期前再读权威状态，续租或已收尾的触发无需开员工会话。
        workspace.triggerTimes = await readEmployeeReconcileTimes(watch.root);
        pending.triggers = false;
      }
      if (!current()) return;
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
      // 轮询降级：无 LIVE 唤醒，按固定间隔注入全量补读，与原轮询实现的查询量级一致。
      for (const workspace of workspaces.values()) {
        if (workspace.liveMode || !workspace.watch?.alive() || at < workspace.nextPollAt) continue;
        workspace.nextPollAt = at + pollIntervalMs;
        mergeFullRead(workspace.pending);
      }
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
      unsubscribe();
      await syncing;
      await Promise.allSettled([...workspaces.values()].map(dropWatch));
      workspaces.clear();
      await Promise.all(running.values());
    },
    wake(database: string, event: Wake) {
      if (stopped) return;
      const workspace = workspaces.get(database);
      if (!workspace) return;
      onWake(workspace.pending, event);
    },
    stats() {
      let live = 0;
      let poll = 0;
      let subscribed = 0;
      for (const workspace of workspaces.values()) {
        if (!workspace.watch?.alive()) continue;
        subscribed += 1;
        if (workspace.liveMode) live += 1;
        else poll += 1;
      }
      return { live, poll, subscribed };
    },
  };
}

export type EmployeeReconcilerHandle = { stop(): Promise<void> };

export function startEmployeeReconciler(): EmployeeReconcilerHandle {
  const runtime = getEmployeeTriggerRuntime();
  registerClaimsRiskHandler(runtime);
  registerProjectManagerHandlers(runtime);
  runtime.start();
  // 生产取证计数：目录查询与经监听会话的工作区读，随 stats 日志每 10 分钟输出一次。
  const counts = { catalog: 0, workspaceReads: 0 };
  const reconciler = createEmployeeReconciler<Surreal>({
    runtime,
    concurrency: env.EMPLOYEE_STARTUP_RECONCILE_CONCURRENCY,
    // 降级开关：poll 模式不注册任何 LIVE，退回固定间隔全量补读，无需回滚版本。
    maxLiveSubscriptions: env.EMPLOYEE_RECONCILE_MODE === "poll" ? 0 : env.EMPLOYEE_RECONCILE_MAX_SUBSCRIPTIONS,
    connection() {
      try {
        const root = getRootConnection();
        return root.isConnected ? root : undefined;
      } catch {
        return undefined;
      }
    },
    async listDatabases() {
      counts.catalog += 1;
      return listActiveWorkspaceDatabases();
    },
    registered(database) {
      return withDeadline(10_000, new Error("employee-registration-timeout"), async signal => {
        const system = await getRootDatabaseSession("_system");
        signal.throwIfAborted();
        const [rows] = await system.query<[unknown[]]>(
          "SELECT VALUE id FROM workspace WHERE db_name = $database AND status = 'active' LIMIT 1;", { database },
        );
        return rows.length === 1;
      });
    },
    watch(connection, database, wake, options) {
      return withDeadline(10_000, new Error("employee-live-open-timeout"), async (timeout) => {
        const signal = AbortSignal.any([timeout, options.signal]);
        const root = await createRootSessionSource(() => connection).newSession(signal);
        const closeSession = () => withDeadline(
          1_000, new Error("employee-live-session-close-timeout"), () => root.closeSession(),
        ).catch(() => undefined);
        const onAbort = () => { void closeSession(); };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          signal.throwIfAborted();
          await root.use({ namespace: env.SURREAL_NS, database });
          const originalQuery = root.query.bind(root);
          root.query = ((...args: unknown[]) => {
            counts.workspaceReads += 1;
            return (originalQuery as (...inner: unknown[]) => unknown)(...args);
          }) as typeof root.query;
          if (!options.live) {
            // 轮询降级：只开读会话，不注册 LIVE；唤醒由固定间隔全量补读替代。
            signal.throwIfAborted();
            return { root, alive: () => true, close: closeSession };
          }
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
  runtime.onSignal((signal) => {
    if (signal.kind === "trigger-failed") {
      reconciler.wake(signal.database, { employee: signal.employeeId });
    }
  });
  const tick = () => {
    void reconciler.tick().catch(() => console.warn("[employee-reconcile] tick failed"));
  };
  tick();
  const timer = setInterval(tick, 1_000);
  const statsTimer = setInterval(() => {
    const snapshot = reconciler.stats();
    console.info("[employee-reconcile] stats", {
      ...snapshot, catalogQueries: counts.catalog, workspaceReads: counts.workspaceReads,
    });
    counts.catalog = 0;
    counts.workspaceReads = 0;
  }, 600_000);
  return { stop() { clearInterval(timer); clearInterval(statsTimer); return reconciler.stop(); } };
}
