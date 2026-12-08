import { openOfficeRuntime } from "../src/lib/office-runtime";
import type { LiveMessage, LiveTableOptions, SurrealConn } from "../src/lib/surreal";

type Row = Record<string, unknown>;
type Tables = {
  user: Row[];
  office_task: Row[];
  office_message: Row[];
  office_report: Row[];
  user_notification: Row[];
  office_meta: Row[];
};

function employeeRow(overrides: Row = {}): Row {
  return {
    id: "user:ve_1",
    email: "ve-1@virtual.local",
    kind: "virtual",
    is_admin: false,
    display_name: "项目经理",
    virtual_profile: { role_key: "project-manager", status: "active" },
    created_at: "2026-09-30T00:00:00Z",
    ...overrides,
  };
}

function taskRow(overrides: Row = {}): Row {
  return {
    id: "office_task:t1",
    goal: "整理债权申报材料",
    status: "open",
    assigner: "user:ve_1",
    assignee: "user:ve_1",
    depth: 0,
    created_at: "2026-09-30T01:00:00Z",
    updated_at: "2026-09-30T01:00:00Z",
    ...overrides,
  };
}

function seedTables(): Tables {
  return {
    user: [employeeRow()],
    office_task: [taskRow()],
    office_message: [{
      id: "office_message:m1", author: "user:ve_1", task: "office_task:t1", body: "已开始检查材料", created_at: "2026-09-30T01:10:00Z",
    }],
    office_report: [{
      id: "office_report:r1", author: "user:ve_1", to: "user:human1", task: "office_task:t1", summary: "第一份报告", created_at: "2026-09-30T01:20:00Z",
    }],
    user_notification: [{
      id: "user_notification:n1", purpose: "office-request", title: "需要补充信息", body: "请提供清单",
      from_employee: "user:ve_1", to_user: "user:human1", created_at: "2026-09-30T01:30:00Z",
    }],
    office_meta: [{ id: "office_meta:office", goal: "完成年度债权申报", state: "active" }],
  };
}

function createHarness(tables: Tables) {
  const liveHandlers = new Map<string, { handler: (message: LiveMessage) => void; active: boolean; options?: LiveTableOptions }>();
  const listeners = new Map<string, Array<() => void>>();
  const queries: string[] = [];
  const updates: Array<{ id: string; patch: Row }> = [];
  const unsubscribed: string[] = [];
  let holdPattern: RegExp | null = null;
  let release: (() => void) | null = null;

  const conn = {
    status: "connected",
    connect: async () => true,
    authenticate: async () => ({}),
    use: async () => ({}),
    close: async () => true,
    subscribe(event: string, listener: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    async query(sql: string, bindings?: Record<string, unknown>) {
      queries.push(sql);
      if (holdPattern?.test(sql)) {
        holdPattern = null;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      if (/^UPDATE \$notification/i.test(sql.trim())) {
        const id = String(bindings?.notification ?? "");
        const row = tables.user_notification.find((candidate) => candidate.id === id);
        if (!row || row.resolved_at != null) return [];
        row.answer = bindings?.answer;
        row.resolution = bindings?.resolution;
        row.resolved_at = new Date().toISOString();
        return [{ ...row }];
      }
      if (/SELECT resolved_at, answer, resolution FROM \$notification/i.test(sql)) {
        const id = String(bindings?.notification ?? "");
        const row = tables.user_notification.find((candidate) => candidate.id === id);
        return row ? [{ resolved_at: row.resolved_at, answer: row.answer, resolution: row.resolution }] : [];
      }
      if (/FROM office_meta/i.test(sql)) return [...tables.office_meta];
      if (/FROM user\b/i.test(sql)) return [...tables.user];
      if (/FROM office_task/i.test(sql)) return [...tables.office_task];
      if (/FROM office_message/i.test(sql)) return [...tables.office_message];
      if (/FROM office_report/i.test(sql)) return [...tables.office_report];
      if (/FROM user_notification/i.test(sql)) return [...tables.user_notification];
      return [];
    },
    async queryRaw() { return []; },
    async liveTable(table: string, handler: (message: LiveMessage) => void, options?: LiveTableOptions) {
      liveHandlers.set(table, { handler, active: true, options });
      return () => {
        unsubscribed.push(table);
        const entry = liveHandlers.get(table);
        if (entry) entry.active = false;
      };
    },
    async updateRecord(id: string, patch: Row) {
      updates.push({ id, patch });
      return { id, ...patch };
    },
    async createRecord() { return {}; },
    async deleteRecord() { return {}; },
    async transaction<T>(run: (tx: unknown) => Promise<T>) { return run({}); },
    async readTransaction<T>(run: (tx: unknown) => Promise<T>) { return run({}); },
  } as unknown as SurrealConn;

  return {
    conn,
    tables,
    queries,
    updates,
    unsubscribed,
    holdQuery(pattern: RegExp) { holdPattern = pattern; },
    releaseQuery() { release?.(); release = null; },
    emit(table: string, action: LiveMessage["action"], value: Row) {
      const entry = liveHandlers.get(table);
      if (!entry) throw new Error(`missing live handler ${table}`);
      entry.handler({ action, value });
    },
    emitStatus(event: "connected" | "reconnecting" | "disconnected") {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    pauseLives() { for (const entry of liveHandlers.values()) entry.options?.onPaused?.(); },
    resumeLives() { for (const entry of liveHandlers.values()) entry.options?.onSubscribed?.(true); },
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

function wakeClient(calls: Array<{ slug: string; notificationId: string }>) {
  return {
    api: {
      workspaces: {
        ":slug": {
          office: {
            requests: {
              ":notificationId": {
                wake: {
                  async $post({ param }: { param: { slug: string; notificationId: string } }) {
                    calls.push(param);
                    return new Response(JSON.stringify({ outcome: "queued" }), { status: 200 });
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

async function snapshotLiveRace(): Promise<void> {
  const h = createHarness(seedTables());
  h.holdQuery(/FROM office_task/i);
  const opened = openOfficeRuntime({ conn: h.conn, slug: "acme" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  h.emit("office_task", "CREATE", taskRow({ id: "office_task:t-live", goal: "LIVE 先到的新任务", created_at: "2026-09-30T02:00:00Z" }));
  h.releaseQuery();
  const runtime = await opened;
  assert(runtime.snapshot.tasks.filter((task) => task.id === "office_task:t-live").length === 1, "snapshot/LIVE 竞态合并后任务重复或丢失");
  assert(runtime.snapshot.employees.length === 1, "快照花名册缺失");
  await runtime.close();
  await runtime.close();
  assert(h.unsubscribed.length === 5, `close 未幂等退订 5 张 LIVE 表：${h.unsubscribed.length}`);
  const before = runtime.snapshot.tasks.length;
  h.emit("office_task", "CREATE", taskRow({ id: "office_task:late" }));
  assert(runtime.snapshot.tasks.length === before, "关闭后的迟到事件污染 runtime");
}

async function reconnectRecovery(): Promise<void> {
  const h = createHarness(seedTables());
  const runtime = await openOfficeRuntime({ conn: h.conn, slug: "acme" });
  h.emitStatus("reconnecting");
  assert(String(runtime.snapshot.connection) === "reconnecting", "重连状态未投影到浏览器 snapshot");
  h.pauseLives();
  h.tables.office_report.push({
    id: "office_report:r-gap", author: "user:ve_1", to: "user:human1", task: "office_task:t1", summary: "断口补查报告", created_at: "2026-09-30T02:30:00Z",
  });
  h.resumeLives();
  h.emitStatus("connected");
  await waitFor(() => runtime.snapshot.reports.some((report) => report.id === "office_report:r-gap"), "重连后未自动补查断口报告");
  assert(String(runtime.snapshot.connection) === "connected", "重连完成状态未恢复 connected");
  await runtime.close();
}

async function fastWorkspaceSwitch(): Promise<void> {
  const oldHarness = createHarness(seedTables());
  const nextHarness = createHarness(seedTables());
  const oldRuntime = await openOfficeRuntime({ conn: oldHarness.conn, slug: "old" });
  const nextRuntime = await openOfficeRuntime({ conn: nextHarness.conn, slug: "new" });
  await oldRuntime.close();
  oldHarness.emit("office_task", "CREATE", taskRow({ id: "office_task:old-late", goal: "旧库迟到任务" }));
  assert(!nextRuntime.snapshot.tasks.some((task) => task.id === "office_task:old-late"), "旧 workspace 迟到事件污染新 workspace");
  assert(nextRuntime.snapshot.tasks.some((task) => task.id === "office_task:t1"), "新 workspace 快照缺失");
  await nextRuntime.close();
}

async function lifecycleAndOfficeRequest(): Promise<void> {
  const h = createHarness(seedTables());
  const lifecycleCalls: Array<{ employeeKey: string; action: string }> = [];
  const wakeCalls: Array<{ slug: string; notificationId: string }> = [];
  const runtime = await openOfficeRuntime({
    conn: h.conn,
    slug: "acme",
    wakeClient: wakeClient(wakeCalls),
    lifecycle: async ({ employeeKey, action }) => {
      lifecycleCalls.push({ employeeKey, action });
      return { ok: true, status: action === "pause" ? "paused" : "active" };
    },
  });
  const paused = await runtime.lifecycleAction("user:ve_1", "pause");
  assert(paused.ok && runtime.snapshot.employees[0]?.status === "paused", "生命周期动作未生效");
  assert(lifecycleCalls.length === 1 && lifecycleCalls[0]?.employeeKey === "ve_1", "生命周期 employeeKey 不正确");

  const resolved = await runtime.resolveNotification("user_notification:n1", "可以选择方案 A");
  assert(resolved.ok, "office-request 解决失败");
  assert(h.updates.length === 0, "office-request 被普通 updateRecord 绕过 CAS");
  assert(h.queries.some((sql) => sql.includes("WHERE resolved_at = NONE")), "office-request 未使用 resolved_at CAS");
  assert(wakeCalls.length === 1 && wakeCalls[0]?.slug === "acme", "office-request 未幂等唤醒");
  await runtime.close();
}

async function runAcceptance(): Promise<{ ok: true; passed: string[] }> {
  const steps: Array<[string, () => Promise<void>]> = [
    ["snapshot-live-race-and-cleanup", snapshotLiveRace],
    ["reconnect-recovery", reconnectRecovery],
    ["fast-workspace-switch", fastWorkspaceSwitch],
    ["lifecycle-and-office-request", lifecycleAndOfficeRequest],
  ];
  const passed: string[] = [];
  for (const [name, step] of steps) {
    await step();
    passed.push(name);
  }
  return { ok: true, passed };
}

declare global {
  interface Window { officeRuntimeAcceptance?: () => Promise<{ ok: true; passed: string[] }> }
}

window.officeRuntimeAcceptance = runAcceptance;
document.body.dataset.ready = "true";
