import { createHash } from "node:crypto";
import { StringRecordId } from "surrealdb";
import { createCallerSession } from "../../src/ai/caller-session";
import {
  getEmployeeTriggerRuntime,
  createProductionEmployeeLifecycle,
  resolveWorkspaceBySlug,
} from "./employee-service";
import type { EmployeeLifecycle } from "./employee-lifecycle";
import type { EmployeeTarget, EmployeeTriggerRuntime, TriggerDelivery, TriggerSession } from "./employee-trigger-runtime";
import {
  OFFICE_BOOTSTRAP_REASON,
  OFFICE_REQUEST_REASON,
  OFFICE_TASK_REASON,
  officeRequestTriggerKey,
  officeTaskTriggerKey,
  registerProjectManagerHandlers,
} from "./project-manager";
import { OFFICE_META_ID, setOfficeTaskStatus } from "./office-domain";

/**
 * 办公室 trigger adapter（VO02）：把办公室领域变化翻译成通用员工 trigger。
 *
 * 覆盖三类投递源：
 * - bootstrap：管理员保存 goal/primary_contact 后的一次性开岗动作——用通用
 *   lifecycle 幂等开岗项目经理（稳定 requestKey），再向 PM 投递稳定幂等键的
 *   office-bootstrap 触发；重复请求收敛到同一员工与同一触发。
 * - 新任务/任务状态：notifyOfficeTask 把"任务落到某员工名下"翻译成
 *   office-task 触发（payloadRef=任务 id，幂等键=office-task:<taskId>）；
 *   PM 在 handler 里创建/级联任务时也经同一键投递，不存在第二套投递通道。
 * - reconciliation：补投仍开放的任务与已回复的请求，恢复订阅中断时遗漏的触发。
 *
 * 边界：本模块不做 SIGNIN、不建会话池、不管租约/重试/预算——全部交给
 * EmployeeTriggerRuntime；root 只筛选待唤醒的员工 ID，领域补扫使用员工会话。
 */

export type Queryable = {
  query<R extends unknown[] = unknown[]>(sql: string, params?: Record<string, unknown>): PromiseLike<R>;
};

type ClosableQueryable = Queryable & { close?(): Promise<unknown> };

/** 项目经理的稳定请求键：sha256(db:key) 派生身份，重试收敛同一员工。 */
export const OFFICE_MANAGER_REQUEST_KEY = "office-bootstrap:project-manager";
export const OFFICE_MANAGER_ROLE_KEY = "project-manager";
/** bootstrap 触发的幂等键：一个 workspace 只开一次岗。 */
export const OFFICE_BOOTSTRAP_KEY = "office-bootstrap";

/** 与 employee-lifecycle 同一推导：稳定 requestKey → 员工 record id。 */
export function officeManagerEmployeeId(database: string): string {
  const hash = createHash("sha256")
    .update(`${database}${OFFICE_MANAGER_REQUEST_KEY}`)
    .digest("hex")
    .slice(0, 24);
  return `user:ve_${hash}`;
}

// ── bootstrap ────────────────────────────────────────────────────────────

export type OfficeBootstrapDeps = {
  lifecycle: EmployeeLifecycle;
  triggerRuntime: OfficeDispatchRuntime;
  resolveWorkspace(slug: string): Promise<{ dbName: string } | null>;
  /** 调用者会话（读 office_meta 前置校验 + 置 active）；生产 = createCallerSession。 */
  callerSession(database: string, rawToken: string): Promise<ClosableQueryable>;
};

export type OfficeBootstrapResult =
  | {
      kind: "ok";
      employeeId: string;
      /** enqueue 的终态：completed / coalesced / waiting。 */
      outcome: string;
      triggerId: string;
      /** 初始任务的确定性 record id（触发完成时必已落库）。 */
      taskId: string;
    }
  | { kind: "workspace-not-found" }
  | { kind: "caller-denied" }
  | { kind: "meta-incomplete"; missing: string[] }
  | { kind: "provision-failed"; reason: string }
  | { kind: "trigger-failed"; error: string };

type MetaRow = { goal?: unknown; primary_contact?: unknown; state?: unknown; import_state?: unknown };

async function readMetaAsCaller(
  session: Queryable,
): Promise<{ goal: string; primaryContact: string | null; state: string; importState: string | null } | null> {
  const [rows] = await session.query<[MetaRow[]]>(
    `SELECT goal, primary_contact, state, import_state FROM ${OFFICE_META_ID};`,
  );
  const row = rows?.[0];
  if (!row) return null;
  return {
    goal: typeof row.goal === "string" ? row.goal : "",
    primaryContact: row.primary_contact == null ? null : String(row.primary_contact),
    state: typeof row.state === "string" ? row.state : "pending",
    importState: row.import_state == null ? null : String(row.import_state),
  };
}

/**
 * VO06 导入门禁：Excel 导入成功或管理员明确 skip 之前不允许开岗
 * （import_state 必须是 imported / skipped）；已 active 的办公室不受门禁影响
 * ——bootstrap 重放天然幂等，追加入口不得回头阻断既有办公室。
 */
function metaReadyForBootstrap(meta: { state: string; importState: string | null }): boolean {
  if (meta.state === "active") return true;
  return meta.importState === "imported" || meta.importState === "skipped";
}

/**
 * 一次性 office bootstrap：
 * 1. 解析 workspace → db（root 只读 _system 索引）；
 * 2. 调用者会话读 office_meta——goal/primary_contact 缺一即拒绝，不消耗触发键；
 * 3. lifecycle.provision 幂等开岗 PM（稳定 requestKey → 同一员工）；
 * 4. office_meta.state → active（管理员自己的写，不是员工代笔）；
 * 5. enqueue office-bootstrap 触发，幂等键恒定——同一 bootstrap 请求的任意
 *    重试都收敛到同一触发行。
 */
export async function bootstrapOffice(
  deps: OfficeBootstrapDeps,
  input: { slug: string; callerToken: string },
): Promise<OfficeBootstrapResult> {
  const workspace = await deps.resolveWorkspace(input.slug);
  if (!workspace) return { kind: "workspace-not-found" };
  const database = workspace.dbName;

  let caller: ClosableQueryable;
  try {
    caller = await deps.callerSession(database, input.callerToken);
  } catch {
    return { kind: "caller-denied" };
  }
  try {
    const meta = await readMetaAsCaller(caller);
    const missing: string[] = [];
    if (!meta?.goal.trim()) missing.push("goal");
    if (!meta?.primaryContact) missing.push("primary_contact");
    if (meta && !metaReadyForBootstrap(meta)) missing.push("import_state");
    if (missing.length) return { kind: "meta-incomplete", missing };

    const provisioned = await deps.lifecycle.provision({
      slug: input.slug,
      callerToken: input.callerToken,
      requestKey: OFFICE_MANAGER_REQUEST_KEY,
      displayName: "项目经理",
      roleKey: OFFICE_MANAGER_ROLE_KEY,
    });
    if (provisioned.kind !== "ok") {
      return { kind: "provision-failed", reason: provisioned.kind };
    }

    await caller.query(`UPDATE ${OFFICE_META_ID} SET state = "active" WHERE state != "active";`);

    registerProjectManagerHandlers(deps.triggerRuntime);
    deps.triggerRuntime.start();
    const result = await deps.triggerRuntime.enqueue({
      database,
      employeeId: provisioned.employee.id,
      reason: OFFICE_BOOTSTRAP_REASON,
      payloadRef: OFFICE_META_ID,
      chainDepth: 0,
      idempotencyKey: OFFICE_BOOTSTRAP_KEY,
    });
    if (result.outcome === "failed") {
      return { kind: "trigger-failed", error: result.error };
    }
    return {
      kind: "ok",
      employeeId: provisioned.employee.id,
      outcome: result.outcome,
      triggerId: result.triggerId,
      taskId: "office_task:pm_initial",
    };
  } finally {
    await caller.close?.().catch(() => undefined);
  }
}

export function createProductionOfficeBootstrap(): (
  input: { slug: string; callerToken: string },
) => Promise<OfficeBootstrapResult> {
  return (input) =>
    bootstrapOffice(
      {
        lifecycle: createProductionEmployeeLifecycle(),
        triggerRuntime: getEmployeeTriggerRuntime(),
        resolveWorkspace: resolveWorkspaceBySlug,
        callerSession: (_database, rawToken) => createCallerSession(rawToken),
      },
      input,
    );
}

// ── 新任务 / 任务状态投递 ────────────────────────────────────────────────

export type OfficeTaskDispatch = {
  database: string;
  /** 任务 assignee（员工 user record id）；runtime 会去 SIGNIN 该员工。 */
  assigneeId: string;
  taskId: string;
  /** 可选重试键：非空时派生新幂等键，用于 failed 任务新建 trigger 重试。 */
  requestKey?: string;
};

type OfficeDispatchRuntime = Pick<EmployeeTriggerRuntime, "enqueue" | "start" | "registerHandler">;

/** 把"任务落到某员工名下"翻译成通用触发；返回 runtime 的终态。 */
export async function notifyOfficeTask(
  runtime: OfficeDispatchRuntime,
  input: OfficeTaskDispatch,
) {
  registerProjectManagerHandlers(runtime);
  runtime.start();
  return runtime.enqueue({
    database: input.database,
    employeeId: input.assigneeId,
    reason: OFFICE_TASK_REASON,
    payloadRef: input.taskId,
    chainDepth: 0,
    idempotencyKey: officeTaskTriggerKey(input.taskId, input.requestKey),
  });
}

// ── 人类请求终态唤醒（VO03） ────────────────────────────────────────────────

/**
 * 把"请求已在收件箱落终态"翻译成通用触发：幂等键 = office-request:<通知 id>，
 * 同一通知的重复唤醒（重复点击、重试、reconcile 补投）都收敛到同一触发。
 */
export async function notifyOfficeRequestResolved(
  runtime: OfficeDispatchRuntime,
  input: { database: string; notificationId: string; employeeId: string },
) {
  registerProjectManagerHandlers(runtime);
  runtime.start();
  return runtime.enqueue({
    database: input.database,
    employeeId: input.employeeId,
    reason: OFFICE_REQUEST_REASON,
    payloadRef: input.notificationId,
    chainDepth: 0,
    idempotencyKey: officeRequestTriggerKey(input.notificationId),
  });
}

export type OfficeRequestWakeDeps = {
  triggerRuntime: OfficeDispatchRuntime;
  resolveWorkspace(slug: string): Promise<{ dbName: string } | null>;
  /** 调用者会话：读通知时被表权限天然限定为收件人/admin 可见。 */
  callerSession(database: string, rawToken: string): Promise<ClosableQueryable>;
};

export type OfficeRequestWakeResult =
  | { kind: "ok"; outcome: string; triggerId: string }
  | { kind: "workspace-not-found" }
  | { kind: "caller-denied" }
  | { kind: "not-found" }
  | { kind: "not-request" }
  | { kind: "unresolved" }
  | { kind: "no-requester" }
  | { kind: "trigger-failed"; error: string };

type RequestRow = {
  id?: unknown;
  purpose?: unknown;
  resolved_at?: unknown;
  from_employee?: unknown;
};

/**
 * 唤醒编排：resolution 已在浏览器侧落库之后调用。
 * 1. 调用者会话读通知——非收件人/非 admin 读不到行，天然鉴权；
 * 2. 校验 purpose/终态/请求员工，未落终态不消耗触发键；
 * 3. 以稳定幂等键投递，恰好一次后续执行。
 */
export async function wakeResolvedOfficeRequest(
  deps: OfficeRequestWakeDeps,
  input: { slug: string; callerToken: string; notificationId: string },
): Promise<OfficeRequestWakeResult> {
  const workspace = await deps.resolveWorkspace(input.slug);
  if (!workspace) return { kind: "workspace-not-found" };
  const database = workspace.dbName;

  let caller: ClosableQueryable;
  try {
    caller = await deps.callerSession(database, input.callerToken);
  } catch {
    return { kind: "caller-denied" };
  }
  try {
    const [rows] = await caller.query<[RequestRow[]]>(
      `SELECT id, purpose, resolved_at, from_employee FROM $notification;`,
      { notification: new StringRecordId(input.notificationId) },
    );
    const row = rows?.[0];
    if (!row) return { kind: "not-found" };
    if (row.purpose !== "office-request") return { kind: "not-request" };
    if (row.resolved_at == null) return { kind: "unresolved" };
    const employee = row.from_employee == null ? "" : String(row.from_employee);
    if (!employee) return { kind: "no-requester" };

    const notificationId = String(row.id);
    const result = await notifyOfficeRequestResolved(deps.triggerRuntime, {
      database,
      notificationId,
      employeeId: employee,
    });
    if (result.outcome === "failed") {
      return { kind: "trigger-failed", error: result.error };
    }
    return { kind: "ok", outcome: result.outcome, triggerId: result.triggerId };
  } finally {
    await caller.close?.().catch(() => undefined);
  }
}

// ── 管理员发起的任务投递（VO06） ─────────────────────────────────────────
//
// onboarding 之后管理员在浏览器里直接创建 office_task（schema 约束
// assigner = fn::current_user()），但浏览器会话无权限写 employee_trigger——
// 投递必须经服务端把"任务落到员工名下"翻译成通用触发。本动作只做读校验 +
// 幂等投递（office-task:<taskId> 键恒定），不产生业务写。

export type OfficeTaskDispatchDeps = {
  triggerRuntime: OfficeDispatchRuntime;
  resolveWorkspace(slug: string): Promise<{ dbName: string } | null>;
  /** 调用者会话：读任务行（admin scope 由路由层先行把关）。 */
  callerSession(database: string, rawToken: string): Promise<ClosableQueryable>;
};

export type OfficeTaskDispatchResult =
  | { kind: "ok"; outcome: string; triggerId: string }
  | { kind: "workspace-not-found" }
  | { kind: "caller-denied" }
  | { kind: "task-not-found" }
  | { kind: "task-terminal"; status: string }
  | { kind: "assignee-not-virtual" }
  | { kind: "assignee-inactive"; status: string }
  | { kind: "trigger-failed"; error: string };

type DispatchTaskRow = {
  id?: unknown;
  status?: unknown;
  assignee?: unknown;
  assignee_kind?: unknown;
  assignee_status?: unknown;
};

export async function dispatchOfficeTask(
  deps: OfficeTaskDispatchDeps,
  input: { slug: string; callerToken: string; taskId: string; requestKey?: string },
): Promise<OfficeTaskDispatchResult> {
  const workspace = await deps.resolveWorkspace(input.slug);
  if (!workspace) return { kind: "workspace-not-found" };
  const database = workspace.dbName;

  let caller: ClosableQueryable;
  try {
    caller = await deps.callerSession(database, input.callerToken);
  } catch {
    return { kind: "caller-denied" };
  }
  try {
    const [rows] = await caller.query<[DispatchTaskRow[]]>(
      `SELECT id, status, assignee,
        assignee.kind AS assignee_kind,
        assignee.virtual_profile.status AS assignee_status
       FROM $task;`,
      { task: new StringRecordId(input.taskId) },
    );
    const task = rows?.[0];
    if (!task) return { kind: "task-not-found" };
    const status = typeof task.status === "string" ? task.status : "";
    const requestKey = input.requestKey?.trim() || undefined;
    if (status === "done" || status === "cancelled" || (status === "failed" && !requestKey)) {
      return { kind: "task-terminal", status };
    }
    if (task.assignee_kind !== "virtual") return { kind: "assignee-not-virtual" };
    const assigneeStatus = typeof task.assignee_status === "string" ? task.assignee_status : "";
    if (assigneeStatus !== "active") {
      return { kind: "assignee-inactive", status: assigneeStatus || "none" };
    }
    const assigneeId = task.assignee == null ? "" : String(task.assignee);
    if (!assigneeId) return { kind: "assignee-not-virtual" };

    const taskId = String(task.id);
    if (status === "failed" && requestKey) {
      await caller.query(
        `UPDATE $task SET status = "open", result = NONE WHERE status = "failed";`,
        { task: new StringRecordId(taskId) },
      );
    }

    const result = await notifyOfficeTask(deps.triggerRuntime, {
      database,
      assigneeId,
      taskId,
      requestKey,
    });
    if (result.outcome === "failed") {
      return { kind: "trigger-failed", error: result.error };
    }
    return { kind: "ok", outcome: result.outcome, triggerId: result.triggerId };
  } finally {
    await caller.close?.().catch(() => undefined);
  }
}

export function createProductionOfficeTaskDispatch(): (
  input: { slug: string; callerToken: string; taskId: string; requestKey?: string },
) => Promise<OfficeTaskDispatchResult> {
  return (input) =>
    dispatchOfficeTask(
      {
        triggerRuntime: getEmployeeTriggerRuntime(),
        resolveWorkspace: resolveWorkspaceBySlug,
        callerSession: (_database, rawToken) => createCallerSession(rawToken),
      },
      input,
    );
}

export function createProductionOfficeRequestWake(): (
  input: { slug: string; callerToken: string; notificationId: string },
) => Promise<OfficeRequestWakeResult> {
  return (input) =>
    wakeResolvedOfficeRequest(
      {
        triggerRuntime: getEmployeeTriggerRuntime(),
        resolveWorkspace: resolveWorkspaceBySlug,
        callerSession: (_database, rawToken) => createCallerSession(rawToken),
      },
      input,
    );
}

// ── 定期 reconciliation ──────────────────────────────────────────────────

export type OfficeReconcileResult = {
  database: string;
  employees: number;
  dispatched: number;
  coalesced: number;
  failed: number;
};

function isMissingOfficeMetaTable(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.includes("'office_meta'") && message.includes("does not exist");
}

const ACTIVE_TRIGGER_STATUSES = new Set(["pending", "leased", "running", "waiting"]);

type TaskTriggerRow = {
  id?: unknown;
  payload_ref?: unknown;
  status?: unknown;
  error_message?: unknown;
};

type OpenOfficeTaskRow = {
  id?: unknown;
  status?: unknown;
  result?: unknown;
};

async function discoverOfficeDeliveries(
  session: TriggerSession,
  database: string,
  employeeId: string,
  activeWaiters: ReadonlySet<string> = new Set(),
): Promise<TriggerDelivery[]> {
  let metaRows: { goal?: unknown; primary_contact?: unknown }[] | undefined;
  try {
    [metaRows] = await session.query<[{ goal?: unknown; primary_contact?: unknown }[]]>(
      `SELECT goal, primary_contact FROM ${OFFICE_META_ID};`,
    );
  } catch (cause) {
    // schema 尚未迁移到办公室领域的 workspace 没有 office_meta 表：视为未开办，不算失败。
    if (isMissingOfficeMetaTable(cause)) return [];
    throw cause;
  }
  const meta = metaRows?.[0];
  const ready =
    typeof meta?.goal === "string" && meta.goal.trim() !== "" && meta.primary_contact != null;
  if (!ready) return [];

  const deliveries: TriggerDelivery[] = [];
  if (employeeId === officeManagerEmployeeId(database)) {
    deliveries.push({
      database,
      employeeId,
      reason: OFFICE_BOOTSTRAP_REASON,
      payloadRef: OFFICE_META_ID,
      chainDepth: 0,
      idempotencyKey: OFFICE_BOOTSTRAP_KEY,
    });
  }

  const employee = new StringRecordId(employeeId);
  const [tasks, resolved, taskTriggers] = await session.query<
    [OpenOfficeTaskRow[], { id?: unknown }[], TaskTriggerRow[]?]
  >(
    `SELECT id, status, result FROM office_task
      WHERE status INSIDE ["open", "in_progress", "blocked"]
        AND assignee = $employee;
     SELECT id FROM user_notification
      WHERE purpose = "office-request" AND resolved_at != NONE
        AND from_employee = $employee;
     SELECT id, payload_ref, status, error_message, created_at FROM employee_trigger
      WHERE employee = $employee AND reason = $taskReason
      ORDER BY created_at DESC;`,
    { employee, taskReason: OFFICE_TASK_REASON },
  );

  const triggersByTask = new Map<string, Array<{ id: string; status: string; errorMessage: string }>>();
  for (const row of taskTriggers ?? []) {
    if (row.id == null || typeof row.payload_ref !== "string") continue;
    const list = triggersByTask.get(row.payload_ref) ?? [];
    list.push({
      id: String(row.id),
      status: typeof row.status === "string" ? row.status : "",
      errorMessage: typeof row.error_message === "string" ? row.error_message : "",
    });
    triggersByTask.set(row.payload_ref, list);
  }

  for (const row of tasks ?? []) {
    if (row.id == null) continue;
    const taskId = String(row.id);
    const triggers = triggersByTask.get(taskId) ?? [];
    if (triggers.length === 0) {
      deliveries.push({
        database,
        employeeId,
        reason: OFFICE_TASK_REASON,
        payloadRef: taskId,
        chainDepth: 0,
        idempotencyKey: officeTaskTriggerKey(taskId),
      });
      continue;
    }
    const hasActive = triggers.some(
      (trigger) => ACTIVE_TRIGGER_STATUSES.has(trigger.status) || activeWaiters.has(trigger.id),
    );
    if (hasActive) continue;
    const taskResult = row.result && typeof row.result === "object"
      ? (row.result as Record<string, unknown>)
      : null;
    if (row.status === "blocked" && taskResult?.waiting_on != null) continue;
    const latest = triggers[0];
    if (latest?.status === "failed") {
      await setOfficeTaskStatus(session, taskId, "failed", {
        error: latest.errorMessage || "trigger-failed",
        failed_trigger: latest.id,
      });
    }
  }

  for (const row of resolved ?? []) {
    if (row.id == null) continue;
    const notificationId = String(row.id);
    deliveries.push({
      database,
      employeeId,
      reason: OFFICE_REQUEST_REASON,
      payloadRef: notificationId,
      chainDepth: 0,
      idempotencyKey: officeRequestTriggerKey(notificationId),
    });
  }
  return deliveries;
}

/** 只向调度器返回有办公室工作且可 SIGNIN 的员工 ID。 */
export async function findOfficeReconcileCandidates(
  root: Queryable,
  database: string,
  employeeIds?: ReadonlySet<string>,
): Promise<string[]> {
  try {
    const [rows] = await root.query<[{ id: unknown }[]]>(
      `RETURN IF array::len((SELECT VALUE id FROM ${OFFICE_META_ID}
        WHERE string::trim(goal) != "" AND primary_contact != NONE)) > 0 {
        LET $candidates = array::concat(
          [$manager],
          (SELECT VALUE assignee FROM office_task
            WHERE status INSIDE ["open", "in_progress", "blocked"] AND assignee != NONE
              AND ($all OR assignee INSIDE $employees)
            GROUP BY assignee),
          (SELECT VALUE from_employee FROM user_notification
            WHERE purpose = "office-request" AND resolved_at != NONE AND from_employee != NONE
              AND ($all OR from_employee INSIDE $employees)
            GROUP BY from_employee)
        );
        SELECT id FROM user WHERE kind = "virtual" AND virtual_profile.status = "active"
          AND id INSIDE $candidates AND ($all OR id INSIDE $employees);
      } ELSE { [] };`,
      {
        manager: new StringRecordId(officeManagerEmployeeId(database)),
        all: employeeIds === undefined,
        employees: [...(employeeIds ?? [])].map((id) => new StringRecordId(id)),
      },
    );
    return rows.map(({ id }) => String(id));
  } catch (cause) {
    if (isMissingOfficeMetaTable(cause)) return [];
    throw cause;
  }
}

export function reconcileOfficeEmployee(
  runtime: Pick<EmployeeTriggerRuntime, "reconcile">,
  target: EmployeeTarget,
) {
  return runtime.reconcile(target, {
    discover: (session, ctx) =>
      discoverOfficeDeliveries(session, target.database, target.employeeId, ctx?.activeWaiters),
  });
}

export async function reconcileOfficeWorkspace(deps: {
  runtime: EmployeeTriggerRuntime;
  root: Queryable;
  database: string;
}): Promise<OfficeReconcileResult> {
  const { runtime, root, database } = deps;
  const employees = await findOfficeReconcileCandidates(root, database);
  const summary = { database, employees: employees.length, dispatched: 0, coalesced: 0, failed: 0 };
  registerProjectManagerHandlers(runtime);
  runtime.start();
  for (const employeeId of employees) {
    const result = await reconcileOfficeEmployee(runtime, { database, employeeId });
    if (!result.deliveries) summary.failed += 1;
    for (const delivery of result.deliveries ?? []) {
      if (delivery.outcome === "completed" || delivery.outcome === "waiting") summary.dispatched += 1;
      else if (delivery.outcome === "coalesced") summary.coalesced += 1;
      else summary.failed += 1;
    }
  }
  return summary;
}
