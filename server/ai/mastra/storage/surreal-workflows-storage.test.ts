import { beforeEach, describe, expect, test } from "bun:test";
import type { WorkflowRunState } from "@mastra/core/workflows";
import { SurrealWorkflowsStorage } from "./surreal-workflows-storage";

type Row = {
  run_id: string;
  workflow_name: string;
  resource_id?: string | null;
  kind: string;
  state: WorkflowRunState;
  status: string;
  terminal_alerted_at?: Date;
  terminal_alert_delivered_at?: Date;
  created_at: Date;
  updated_at: Date;
};

/**
 * 一个最小的 Surreal 会话替身，模拟已 SIGNIN 到某个 workspace database 的调用者会话。
 * 只解释本 storage 实际发出的 workflow_run 语句，按 run_id 主键在内存里读写。
 */
function fakeSession(rows: Map<string, Row>, opts: { failWrites?: boolean } = {}) {
  return {
    query: async (sql: string, params?: Record<string, unknown>) => {
      if (sql.includes("terminal_alert_delivered_at")) {
        if (opts.failWrites) throw new Error("session unavailable");
        const row = rows.get(String(params?.runId));
        if (!row || !row.terminal_alerted_at || (params?.workflowName && row.workflow_name !== params.workflowName)) return [[]];
        row.terminal_alert_delivered_at = new Date();
        return [[{ ...row }]];
      }
      if (sql.includes("terminal_alerted_at")) {
        if (opts.failWrites) throw new Error("session unavailable");
        const row = rows.get(String(params?.runId));
        if (!row || row.terminal_alerted_at || (params?.workflowName && row.workflow_name !== params.workflowName)) return [[]];
        row.terminal_alerted_at = new Date();
        return [[{ ...row }]];
      }
      if (sql.includes("RETURN session::db()")) {
        return ["ws_test"];
      }
      if (sql.includes("INSERT INTO workflow_run") || sql.includes("UPSERT") || sql.includes("UPDATE workflow_run")) {
        if (opts.failWrites) throw new Error("session unavailable");
        const content = params?.content as Partial<Row> | undefined;
        if (!content?.run_id) return [[]];
        const existing = rows.get(content.run_id);
        rows.set(content.run_id, {
          run_id: content.run_id,
          workflow_name: content.workflow_name ?? existing?.workflow_name ?? "",
          resource_id: content.resource_id ?? existing?.resource_id ?? null,
          kind: content.kind ?? existing?.kind ?? "router",
          state: content.state ?? existing?.state ?? ({} as WorkflowRunState),
          status: content.status ?? existing?.status ?? "running",
          terminal_alerted_at: existing?.terminal_alerted_at,
          terminal_alert_delivered_at: existing?.terminal_alert_delivered_at,
          created_at: existing?.created_at ?? (content.created_at as Date) ?? new Date(),
          updated_at: (content.updated_at as Date) ?? new Date(),
        });
        return [[]];
      }
      if (sql.includes("SELECT") && sql.includes("FROM workflow_run") && sql.includes("run_id = $runId")) {
        const row = rows.get(String(params?.runId));
        const matchesName = !params?.workflowName || row?.workflow_name === params?.workflowName;
        return [row && matchesName ? [row] : []];
      }
      if (sql.includes("SELECT") && sql.includes("FROM workflow_run")) {
        let all = Array.from(rows.values());
        if (params?.workflowName) all = all.filter((r) => r.workflow_name === params.workflowName);
        if (params?.status) all = all.filter((r) => r.status === params.status);
        if (params?.resourceId) all = all.filter((r) => r.resource_id === params.resourceId);
        all.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
        if (sql.includes("count()")) return [all, [{ total: all.length }]];
        return [all, [{ total: all.length }]];
      }
      if (sql.includes("DELETE workflow_run") && sql.includes("run_id = $runId")) {
        rows.delete(String(params?.runId));
        return [[]];
      }
      return [[]];
    },
    capturedSql: [] as string[],
  };
}

function snapshot(runId: string, status: WorkflowRunState["status"] = "suspended"): WorkflowRunState {
  return {
    runId,
    status,
    value: {},
    context: { input: { prompt: "打开巡检工作簿" } } as unknown as WorkflowRunState["context"],
    serializedStepGraph: [],
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    waitingPaths: {},
    timestamp: 1_772_000_000_000,
  };
}

describe("SurrealWorkflowsStorage（绑定调用者 surrealSession）", () => {
  let rows: Map<string, Row>;
  let session: ReturnType<typeof fakeSession>;
  let storage: SurrealWorkflowsStorage;

  beforeEach(() => {
    rows = new Map();
    session = fakeSession(rows);
    storage = new SurrealWorkflowsStorage(() => ({ db: session as never, subject: "user:test" }));
  });

  test("persist 后能 load 回同一个暂停态，状态来自 snapshot", async () => {
    const state = snapshot("run-1", "suspended");
    await storage.persistWorkflowSnapshot({ workflowName: "router", runId: "run-1", snapshot: state });

    await expect(storage.loadWorkflowSnapshot({ workflowName: "router", runId: "run-1" })).resolves.toEqual(state);
    expect(rows.get("run-1")?.status).toBe("suspended");
  });

  test("运行中权益失效后拒绝保存终态快照，已有快照仍可读", async () => {
    let lapsed = false;
    const guarded = new SurrealWorkflowsStorage(
      () => ({ db: fakeSession(rows) as never, subject: "user:test" }),
      { assertWritable: async () => { if (lapsed) throw new Error("workspace-read-only"); } },
    );
    const initial = snapshot("run-lapse", "running");
    await guarded.persistWorkflowSnapshot({ workflowName: "router", runId: "run-lapse", snapshot: initial });
    lapsed = true;
    await expect(guarded.persistWorkflowSnapshot({
      workflowName: "router", runId: "run-lapse", snapshot: snapshot("run-lapse", "suspended"),
    })).rejects.toThrow("workspace-read-only");
    expect(await guarded.loadWorkflowSnapshot({ workflowName: "router", runId: "run-lapse" })).toEqual(initial);
  });

  test("storage 写入不携带 owner_user，让 workflow_run schema 用 DEFAULT $auth 归因", async () => {
    const captured: Record<string, unknown>[] = [];
    const spySession = {
      query: async (_sql: string, params?: Record<string, unknown>) => {
        if (params?.content) captured.push(params.content as Record<string, unknown>);
        return [[]];
      },
    };
    const spyStorage = new SurrealWorkflowsStorage(() => ({ db: spySession as never, subject: "user:alice" }));
    await spyStorage.persistWorkflowSnapshot({ workflowName: "router", runId: "run-x", snapshot: snapshot("run-x") });

    expect(captured.length).toBeGreaterThan(0);
    for (const content of captured) {
      expect(content).not.toHaveProperty("owner_user");
      expect(content).not.toHaveProperty("workspace");
    }
  });

  test("OIDC subject 不是 record id 时也不会被包装成 owner_user", async () => {
    const captured: Record<string, unknown>[] = [];
    const spySession = {
      query: async (_sql: string, params?: Record<string, unknown>) => {
        if (params?.content) captured.push(params.content as Record<string, unknown>);
        return [[]];
      },
    };
    const spyStorage = new SurrealWorkflowsStorage(() => ({ db: spySession as never, subject: "auth0|user-123" }));

    await expect(
      spyStorage.persistWorkflowSnapshot({ workflowName: "router", runId: "run-oidc-sub", snapshot: snapshot("run-oidc-sub") }),
    ).resolves.toBeUndefined();

    expect(captured).toHaveLength(1);
    expect(captured[0]).not.toHaveProperty("owner_user");
  });

  test("每次操作都从注入的 resolver 取当前会话", async () => {
    let calls = 0;
    const storageWithCounter = new SurrealWorkflowsStorage(() => {
      calls += 1;
      return { db: session as never, subject: "user:test" };
    });
    await storageWithCounter.persistWorkflowSnapshot({ workflowName: "router", runId: "run-2", snapshot: snapshot("run-2") });
    await storageWithCounter.loadWorkflowSnapshot({ workflowName: "router", runId: "run-2" });
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("listWorkflowRuns 支持按 workflowName 过滤", async () => {
    await storage.persistWorkflowSnapshot({ workflowName: "router", runId: "router-run", snapshot: snapshot("router-run") });
    await storage.persistWorkflowSnapshot({ workflowName: "office-employee", runId: "emp-run", snapshot: snapshot("emp-run") });

    const result = await storage.listWorkflowRuns({ workflowName: "router" });
    expect(result.total).toBe(1);
    expect(result.runs.map((r) => r.runId)).toEqual(["router-run"]);
  });

  test("resourceId 会写入、回读，并可用于 listWorkflowRuns 过滤", async () => {
    const state = snapshot("run-resource");
    await storage.persistWorkflowSnapshot({
      workflowName: "router",
      runId: "run-resource",
      resourceId: "memory_resource:abc",
      snapshot: state,
    });
    await storage.persistWorkflowSnapshot({
      workflowName: "router",
      runId: "run-other",
      resourceId: "memory_resource:def",
      snapshot: snapshot("run-other"),
    });

    const loaded = await storage.getWorkflowRunById({ workflowName: "router", runId: "run-resource" });
    expect(loaded?.resourceId).toBe("memory_resource:abc");

    const result = await storage.listWorkflowRuns({ workflowName: "router", resourceId: "memory_resource:abc" });
    expect(result.total).toBe(1);
    expect(result.runs.map((r) => r.runId)).toEqual(["run-resource"]);
  });

  test("resume 语义：updateWorkflowState 把 status 从 suspended 改回 running", async () => {
    await storage.persistWorkflowSnapshot({ workflowName: "router", runId: "run-3", snapshot: snapshot("run-3", "suspended") });
    await storage.updateWorkflowState({ workflowName: "router", runId: "run-3", opts: { status: "running" } });

    const reloaded = await storage.loadWorkflowSnapshot({ workflowName: "router", runId: "run-3" });
    expect(reloaded?.status).toBe("running");
    expect(rows.get("run-3")?.status).toBe("running");
  });

  test("deleteWorkflowRunById 删除后 load 返回 null", async () => {
    await storage.persistWorkflowSnapshot({ workflowName: "router", runId: "run-4", snapshot: snapshot("run-4") });
    await storage.deleteWorkflowRunById({ workflowName: "router", runId: "run-4" });
    await expect(storage.loadWorkflowSnapshot({ workflowName: "router", runId: "run-4" })).resolves.toBeNull();
  });


  test("failed/cancelled 终态只在同一 run 首次触发告警回调", async () => {
    const events: Array<{ workspace: string; workflowName: string; runId: string; status: string }> = [];
    const alerting = new SurrealWorkflowsStorage(
      () => ({ db: session as never, subject: "user:test" }),
      { onTerminalRun: (event) => { events.push(event); } },
    );

    await alerting.persistWorkflowSnapshot({ workflowName: "router", runId: "run-alert", snapshot: snapshot("run-alert", "failed") });
    await alerting.persistWorkflowSnapshot({ workflowName: "router", runId: "run-alert", snapshot: snapshot("run-alert", "failed") });
    await alerting.persistWorkflowSnapshot({ workflowName: "router", runId: "run-alert", snapshot: snapshot("run-alert", "canceled" as never) });

    expect(events).toEqual([{ workspace: "ws_test", workflowName: "router", runId: "run-alert", status: "failed" }]);
    expect(rows.get("run-alert")?.terminal_alerted_at).toBeInstanceOf(Date);
    expect(rows.get("run-alert")?.terminal_alert_delivered_at).toBeInstanceOf(Date);
  });

  test("running/suspended/success 不触发终态告警；cancelled 触发且事件不带 snapshot 用户内容", async () => {
    const events: Array<{ workspace: string; workflowName: string; runId: string; status: string }> = [];
    const alerting = new SurrealWorkflowsStorage(
      () => ({ db: session as never, subject: "user:test" }),
      { onTerminalRun: (event) => { events.push(event); } },
    );

    await alerting.persistWorkflowSnapshot({ workflowName: "router", runId: "run-nonterminal", snapshot: snapshot("run-nonterminal", "running" as never) });
    await alerting.persistWorkflowSnapshot({ workflowName: "router", runId: "run-suspended", snapshot: snapshot("run-suspended", "suspended") });
    await alerting.persistWorkflowSnapshot({ workflowName: "router", runId: "run-success", snapshot: snapshot("run-success", "success" as never) });
    await alerting.persistWorkflowSnapshot({ workflowName: "router", runId: "run-cancelled", snapshot: snapshot("run-cancelled", "cancelled" as never) });

    expect(events).toEqual([{ workspace: "ws_test", workflowName: "router", runId: "run-cancelled", status: "cancelled" }]);
    expect(JSON.stringify(events)).not.toContain("打开巡检工作簿");
    expect(JSON.stringify(events)).not.toContain("user:test");
  });

  test("告警回调失败不影响 workflow_run 终态持久化", async () => {
    const alerting = new SurrealWorkflowsStorage(
      () => ({ db: session as never, subject: "user:test" }),
      { onTerminalRun: () => { throw new Error("alert backend down"); } },
    );

    await expect(alerting.persistWorkflowSnapshot({
      workflowName: "router", runId: "run-alert-failure", snapshot: snapshot("run-alert-failure", "failed"),
    })).resolves.toBeUndefined();
    expect(rows.get("run-alert-failure")?.status).toBe("failed");
    expect(rows.get("run-alert-failure")?.terminal_alerted_at).toBeInstanceOf(Date);
    expect(rows.get("run-alert-failure")?.terminal_alert_delivered_at).toBeUndefined();
  });

  test("写入失败会抛到 workflow 引擎层，错误包含 workflowName/runId 便于 RunBus 暴露", async () => {
    const failing = new SurrealWorkflowsStorage(() => ({ db: fakeSession(rows, { failWrites: true }) as never, subject: "user:test" }));
    await expect(
      failing.persistWorkflowSnapshot({ workflowName: "router", runId: "degraded", snapshot: snapshot("degraded") }),
    ).rejects.toThrow(/router.*degraded|degraded.*router/);
  });
});
