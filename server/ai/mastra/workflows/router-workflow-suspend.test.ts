import { beforeEach, describe, expect, test } from "bun:test";
import type { WorkflowRunState } from "@mastra/core/workflows";

// 共享一个 in-memory storage：跨进程重启场景里，第二个 mastra 实例也复用同一份 workflowRows。
type WorkflowRow = {
  run_id: string;
  workflow_name: string;
  kind: string;
  state: WorkflowRunState;
  status: string;
};

const workflowRows = new Map<string, WorkflowRow>();

// 模拟已 SIGNIN 到当前 workspace database 的调用者会话，按 run_id 主键读写 workflow_run 表。
// 取代已退役的 getLocalDb：storage 通过注入的 resolver 拿这个会话，不再有全局 / root 连接。
const fakeSession = {
  query: async (sql: string, params?: Record<string, unknown>) => {
    if (sql.includes("INSERT INTO workflow_run") || sql.includes("UPSERT") || sql.includes("UPDATE workflow_run")) {
      const content = params?.content as Partial<WorkflowRow> | undefined;
      if (content?.run_id) {
        const existing = workflowRows.get(content.run_id);
        workflowRows.set(content.run_id, {
          run_id: content.run_id,
          workflow_name: content.workflow_name ?? existing?.workflow_name ?? "",
          kind: content.kind ?? existing?.kind ?? "router",
          state: content.state ?? existing?.state ?? ({} as WorkflowRunState),
          status: content.status ?? existing?.status ?? "running",
        });
      }
      return [[]];
    }
    if (sql.includes("SELECT") && sql.includes("FROM workflow_run") && sql.includes("run_id = $runId")) {
      const row = workflowRows.get(String(params?.runId));
      const matchesName = !params?.workflowName || row?.workflow_name === params?.workflowName;
      return [row && matchesName ? [row] : []];
    }
    if (sql.includes("SELECT") && sql.includes("FROM workflow_run")) {
      const rows = Array.from(workflowRows.values());
      return [rows, [{ total: rows.length }]];
    }
    if (sql.includes("DELETE workflow_run") && sql.includes("run_id = $runId")) {
      workflowRows.delete(String(params?.runId));
      return [[]];
    }
    return [[]];
  },
};
const getSession = () => ({ db: fakeSession as never, subject: "user:test" });

import { Mastra } from "@mastra/core";
import { RequestContext } from "@mastra/core/request-context";
import { SurrealMastraStore } from "../storage/surreal-store";
import {
  createRouterWorkflow,
  ROUTER_RUNTIME_KEY,
  ROUTER_WORKFLOW_ID,
  type RouterRuntime,
  type SubAgentExecutors,
} from "./router-workflow";
import type { RouterLlmCaller } from "./router-classifier";
import { WorkflowSuspendedEventSchema, type AiContextSnapshot, type WorkflowSuspendedEvent } from "@surreal-ck/shared";

const emptyContext: AiContextSnapshot = {
  route: { screen: "home" },
  workbook: null,
  sheet: null,
  selectedRow: null,
  contextHint: "",
};

function buildMastra() {
  return new Mastra({
    storage: new SurrealMastraStore(getSession),
    workflows: { [ROUTER_WORKFLOW_ID]: createRouterWorkflow() },
  });
}

function makeRuntime(overrides: Partial<RouterRuntime>): RouterRuntime {
  return {
    userContext: emptyContext,
    // 这些 suspend/resume 用例用自定义 executor，不真正跑 tool，session 仅占位。
    surrealSession: { query: async () => [] } as never,
    executors: overrides.executors!,
    llmCaller: overrides.llmCaller!,
    streamId: "stream-1",
    runId: "run-1",
    ...overrides,
  };
}

describe("router workflow suspend & resume", () => {
  beforeEach(() => {
    workflowRows.clear();
  });

  test.each([
    ["ambiguous", "navigation"],
    ["resource-candidates", "resource-retrieval"],
  ] as const)("%s 候选为空时以未命中文案结束，无暂停事件或栅栏", async (kind, category) => {
    const events: WorkflowSuspendedEvent[] = [];
    const queries: string[] = [];
    const emptyStep = async () => ({ text: "", confirmed: {} });
    const executors: SubAgentExecutors = {
      navigation: emptyStep,
      dashboard: emptyStep,
      "row-analysis": emptyStep,
      chitchat: emptyStep,
      [category]: async () => ({
        text: "找到多个候选，请选择。",
        confirmed: {},
        suspend: { kind, candidates: [] },
      }),
    };
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({
      executors,
      planOverride: [{ category, taskText: "查找不存在的结果" }],
      onSuspend: (event) => events.push(event),
      surrealSession: { query: async (sql: string) => { queries.push(sql); return [[]]; } } as never,
    }));

    const run = await buildMastra().getWorkflow(ROUTER_WORKFLOW_ID).createRun();
    const result = await run.start({ inputData: { text: "查找不存在的结果" }, requestContext: rc });

    expect(result).toMatchObject({ status: "success", result: { finalText: "", replyParts: [{ code: kind === "ambiguous" ? "noMatch" : "noResources" }] } });
    expect(events).toEqual([]);
    expect(queries.some((sql) => sql.includes("chat_write_fence"))).toBe(false);
    expect(workflowRows.get(run.runId)?.status).toBe("success");
  });

  test("executor 返回 suspend.ambiguous 时 workflow 状态为 suspended，候选写入 storage", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"找张三的记录"}]`;
    const executors: SubAgentExecutors = {
      navigation: async () => ({
        text: "",
        confirmed: {},
        suspend: {
          kind: "ambiguous",
          candidates: [
            { id: "record:abc", label: "张三 / DEV-2026-001" },
            { id: "record:def", label: "张三 / DEV-2026-002" },
          ],
        },
      }),
      dashboard: async () => ({ text: "x", confirmed: {} }),
      "row-analysis": async () => ({ text: "x", confirmed: {} }),
      chitchat: async () => ({ text: "x", confirmed: {} }),
    };

    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm }));

    const result = await run.start({ inputData: { text: "找张三的记录" }, requestContext: rc });

    expect(result.status).toBe("suspended");
    // storage 中能看到该 run，状态为 suspended
    const stored = await new SurrealMastraStore(getSession).stores.workflows.getWorkflowRunById({
      workflowName: ROUTER_WORKFLOW_ID,
      runId: run.runId,
    });
    expect(stored).not.toBeNull();
    const snap = stored?.snapshot as { status?: string } | undefined;
    expect(snap?.status).toBe("suspended");
  });

  test("ambiguous candidates > 20 时只暴露前 20 + truncated:true（通过 onSuspend 回调）", async () => {
    const candidates = Array.from({ length: 25 }, (_, i) => ({ id: `r:${i}`, label: `R${i}` }));
    const llm: RouterLlmCaller = async () => `[{"category":"navigation","taskText":"x"}]`;
    const executors: SubAgentExecutors = {
      navigation: async () => ({ text: "", confirmed: {}, suspend: { kind: "ambiguous", candidates } }),
      dashboard: async () => ({ text: "", confirmed: {} }),
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    const events: Array<{ truncated?: boolean; count: number }> = [];
    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(
      ROUTER_RUNTIME_KEY,
      makeRuntime({
        executors,
        llmCaller: llm,
        onSuspend: (e) => {
          if (e.kind === "ambiguous-candidates") {
            events.push({ truncated: e.truncated, count: e.candidates.length });
          }
        },
      }),
    );

    await run.start({ inputData: { text: "x" }, requestContext: rc });

    expect(events).toEqual([{ truncated: true, count: 20 }]);
  });

  test("resource-candidates 支持多选 resourceIds resume 并生成 citation answer", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"resource-retrieval","taskText":"查找设备故障案例"}]`;
    const events: Array<{ kind: string; count: number }> = [];
    const seenResourceIds: string[][] = [];
    const executors: SubAgentExecutors = {
      navigation: async () => ({ text: "", confirmed: {} }),
      dashboard: async () => ({ text: "", confirmed: {} }),
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      "resource-retrieval": async () => ({
        text: "",
        confirmed: {},
        suspend: {
          kind: "resource-candidates",
          candidates: [
            { id: "resource_item:r1", label: "资料 A", summary: "A", score: 0.4 },
            { id: "resource_item:r2", label: "资料 B", summary: "B", score: 0.3 },
          ],
        },
      }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({
      executors,
      llmCaller: llm,
      onSuspend: (event) => {
        if (event.kind === "resource-candidates") {
          events.push({ kind: event.kind, count: event.candidates.length });
        }
      },
      answerResourceSelection: async ({ resourceIds }) => {
        seenResourceIds.push(resourceIds);
        return {
          text: "已基于所选资源回答 [1][2]",
          citations: [
            { index: 1, resourceId: "resource_item:r1", title: "资料 A" },
            { index: 2, resourceId: "resource_item:r2", title: "资料 B" },
          ],
        };
      },
    }));

    const first = await run.start({ inputData: { text: "查找设备故障案例" }, requestContext: rc });
    expect(first.status).toBe("suspended");
    expect(events).toEqual([{ kind: "resource-candidates", count: 2 }]);

    const rc2 = new RequestContext();
    rc2.set(ROUTER_RUNTIME_KEY, makeRuntime({
      executors,
      llmCaller: llm,
      answerResourceSelection: async ({ resourceIds }) => {
        seenResourceIds.push(resourceIds);
        return {
          text: "已基于所选资源回答 [1][2]",
          citations: [
            { index: 1, resourceId: "resource_item:r1", title: "资料 A" },
            { index: 2, resourceId: "resource_item:r2", title: "资料 B" },
          ],
        };
      },
    }));
    const resumed = await run.resume({
      resumeData: {
        decision: {
          kind: "resource-candidates-chosen",
          resourceIds: ["resource_item:r1", "resource_item:r2"],
        },
      },
      requestContext: rc2,
    });

    expect(resumed.status).toBe("success");
    if (resumed.status === "success") {
      expect(resumed.result.finalText).toContain("[1][2]");
    }
    expect(seenResourceIds).toEqual([["resource_item:r1", "resource_item:r2"]]);
  });

  test("恢复检索时返回空资源候选，以未命中文案结束本步", async () => {
    const events: WorkflowSuspendedEvent[] = [];
    const emptyStep = async () => ({ text: "", confirmed: {} });
    const executors: SubAgentExecutors = {
      navigation: emptyStep,
      dashboard: emptyStep,
      "row-analysis": emptyStep,
      chitchat: emptyStep,
      "resource-retrieval": async ({ selectedResourceIds }) => ({
        text: "",
        confirmed: {},
        suspend: {
          kind: "resource-candidates",
          candidates: selectedResourceIds ? [] : [{ id: "resource_item:r1", label: "资料一" }],
        },
      }),
    };
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({
      executors,
      planOverride: [{ category: "resource-retrieval", taskText: "查找合同资料" }],
      openContentSession: async () => { throw new Error("该测试只模拟已恢复的检索 executor"); },
      onSuspend: (event) => events.push(event),
    }));
    const run = await buildMastra().getWorkflow(ROUTER_WORKFLOW_ID).createRun();
    expect((await run.start({ inputData: { text: "查找合同资料" }, requestContext: rc })).status).toBe("suspended");

    const result = await run.resume({
      resumeData: { decision: { kind: "resource-candidates-chosen", resourceIds: ["resource_item:r1"] } },
      requestContext: rc,
    });
    expect(result).toMatchObject({ status: "success", result: { finalText: "", replyParts: [{ code: "noResources" }] } });
    expect(events).toHaveLength(1);
  });

  test("manual-research suspend 通过 onSuspend 暴露 sessionId", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"resource-retrieval","taskText":"查找设备故障案例"}]`;
    const events: Array<{ sessionId: string; query: string }> = [];
    const executors: SubAgentExecutors = {
      navigation: async () => ({ text: "", confirmed: {} }),
      dashboard: async () => ({ text: "", confirmed: {} }),
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      "resource-retrieval": async () => ({
        text: "",
        confirmed: {},
        suspend: {
          kind: "manual-research",
          sessionId: "research_session:s1",
          workspaceId: "workspace:demo",
          query: "查找设备故障案例",
          resourceType: "generic_note",
        },
      }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({
      executors,
      llmCaller: llm,
      onSuspend: (event) => {
        if (event.kind === "manual-research") {
          events.push({ sessionId: event.sessionId, query: event.query });
        }
      },
    }));

    const result = await run.start({ inputData: { text: "查找设备故障案例" }, requestContext: rc });

    expect(result.status).toBe("suspended");
    expect(events).toEqual([{ sessionId: "research_session:s1", query: "查找设备故障案例" }]);
  });

  test("resume candidate-chosen 后第二步 executor 看到 confirmed.resolvedRecord", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"找张三"},{"category":"dashboard","taskText":"对张三做统计"}]`;
    const seen: Array<{ confirmed: unknown; taskText: string }> = [];
    const executors: SubAgentExecutors = {
      navigation: async () => ({
        text: "",
        confirmed: {},
        suspend: {
          kind: "ambiguous",
          candidates: [
            { id: "record:abc", label: "张三 / DEV-1" },
            { id: "record:def", label: "张三 / DEV-2" },
          ],
        },
      }),
      dashboard: async ({ shared, taskText }) => {
        seen.push({ confirmed: { ...shared.confirmed }, taskText });
        return { text: "已生成草稿", confirmed: {} };
      },
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm }));
    const first = await run.start({ inputData: { text: "..." }, requestContext: rc });
    expect(first.status).toBe("suspended");

    const rc2 = new RequestContext();
    rc2.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm }));
    const resumed = await run.resume({
      resumeData: { decision: { kind: "candidate-chosen", candidateId: "record:abc" } },
      requestContext: rc2,
    });
    expect(resumed.status).toBe("success");
    expect(seen).toHaveLength(1);
    expect(seen[0].confirmed).toEqual({ resolvedRecord: { id: "record:abc", label: "张三 / DEV-1" } });
  });

  test("candidate-cancelled 后续步骤不执行，workflow status=success（已取消）", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"a"},{"category":"dashboard","taskText":"b"}]`;
    const dashboardCalls: number[] = [];
    const executors: SubAgentExecutors = {
      navigation: async () => ({
        text: "",
        confirmed: {},
        suspend: {
          kind: "ambiguous",
          candidates: [{ id: "x:1", label: "X" }],
        },
      }),
      dashboard: async () => {
        dashboardCalls.push(1);
        return { text: "should-not-run", confirmed: {} };
      },
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };
    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm }));
    await run.start({ inputData: { text: "..." }, requestContext: rc });
    const resumed = await run.resume({
      resumeData: { decision: { kind: "candidate-cancelled" } },
      requestContext: rc,
    });
    expect(dashboardCalls).toEqual([]);
    expect(["success", "cancelled"]).toContain(resumed.status);
  });

  test("await-write-confirm：plan 末步是写操作时 workflow 进入 suspended 等待确认", async () => {
    const llm: RouterLlmCaller = async () => `[{"category":"dashboard","taskText":"做统计图"}]`;
    const writeIntent = { type: "dashboardDraft" as const, draft: { title: "T" } };
    const executors: SubAgentExecutors = {
      navigation: async () => ({ text: "", confirmed: {} }),
      dashboard: async () => ({
        text: "",
        confirmed: {},
        suspend: { kind: "await-write-confirm", intent: writeIntent },
      }),
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm }));
    const r = await run.start({ inputData: { text: "..." }, requestContext: rc });
    expect(r.status).toBe("suspended");

    const resumed = await run.resume({
      resumeData: { decision: { kind: "write-confirmed" } },
      requestContext: rc,
    });
    expect(resumed.status).toBe("success");
  });

  test("待办创建提案通过公开暂停事件暴露，用户确认前不执行任何业务写入", async () => {
    const llm: RouterLlmCaller = async () =>
      '[{"category":"row-analysis","taskText":"提出补全建议"}]';
    let businessQueries = 0;
    // 栅栏行（PG-1 的 chat_write_fence）不是业务写：它只标记「这次暂停待确认」，
    // 用户确认前不得触碰任何业务表才是本测试要钉的不变量。
    const seenSql: string[] = [];
    const businessSession = { query: async (sql: string) => {
      seenSql.push(sql);
      if (!sql.includes("chat_write_fence")) businessQueries += 1;
      return [[]];
    } } as never;
    const proposal = {
      type: "record-write-proposal" as const,
      operation: "create" as const,
      sheetId: "sheet:tasks",
      proposals: [
        {
          field: "task_name",
          currentValue: null,
          suggestedValue: "补充送货签收单",
          basis: "关联材料记录标记为缺失",
          confidence: "high" as const,
        },
        {
          field: "due_date",
          currentValue: null,
          suggestedValue: "2026-07-20T00:00:00.000Z",
          basis: "按模板检查重点提出的建议期限",
          confidence: "medium" as const,
        },
      ],
    };
    const executors: SubAgentExecutors = {
      navigation: async () => ({ text: "", confirmed: {} }),
      dashboard: async () => ({ text: "", confirmed: {} }),
      "row-analysis": async () => ({
        text: "已生成待办写入提案，等待确认。",
        confirmed: {},
        suspend: { kind: "await-write-confirm", intent: proposal },
      }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };
    const events: unknown[] = [];
    const mastra = buildMastra();
    const run = await mastra.getWorkflow(ROUTER_WORKFLOW_ID).createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({
      executors,
      llmCaller: llm,
      surrealSession: businessSession,
      onSuspend: (event) => events.push(event),
    }));

    const result = await run.start({ inputData: { text: "提出补全建议" }, requestContext: rc });

    expect(result.status).toBe("suspended");
    // 确认前零业务写；栅栏行已建，且键与公开事件一致。
    expect(businessQueries).toBe(0);
    expect(seenSql.filter((sql) => sql.includes("chat_write_fence")).length).toBeGreaterThan(0);
    expect(WorkflowSuspendedEventSchema.safeParse(events[0]).success).toBe(true);
    expect(events[0]).toMatchObject({
      kind: "await-write-confirm",
      suspendKey: expect.stringMatching(/^execute-one#\d+$/),
      intent: proposal,
    });
  });

  test("resume 写入 confirmed.resolvedRecord 前经过 zod 校验：候选 label 缺失则视为取消", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"a"},{"category":"dashboard","taskText":"b"}]`;
    const dashCalls: number[] = [];
    const executors: SubAgentExecutors = {
      navigation: async () => ({
        text: "",
        confirmed: {},
        // 故意构造空 label 候选
        suspend: { kind: "ambiguous", candidates: [{ id: "x:1", label: "" } as { id: string; label: string }] },
      }),
      dashboard: async ({ shared }) => {
        dashCalls.push(1);
        return { text: JSON.stringify(shared.confirmed), confirmed: {} };
      },
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };
    const mastra = buildMastra();
    const wf = mastra.getWorkflow(ROUTER_WORKFLOW_ID);
    const run = await wf.createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm }));
    await run.start({ inputData: { text: "..." }, requestContext: rc });
    const resumed = await run.resume({
      resumeData: { decision: { kind: "candidate-chosen", candidateId: "x:1" } },
      requestContext: rc,
    });
    // 第二步未执行 = 校验失败被当作取消
    expect(dashCalls).toEqual([]);
    expect(["success", "cancelled"]).toContain(resumed.status);
  });

  test("跨进程模拟：第一个 mastra 实例 suspend 后丢弃，第二个实例 createRun(runId) + resume 接续", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"a"},{"category":"dashboard","taskText":"b"}]`;
    const seen: Array<unknown> = [];

    const baseExecutors: SubAgentExecutors = {
      navigation: async () => ({
        text: "",
        confirmed: {},
        suspend: {
          kind: "ambiguous",
          candidates: [
            { id: "record:abc", label: "张三 / DEV-1" },
            { id: "record:def", label: "张三 / DEV-2" },
          ],
        },
      }),
      dashboard: async ({ shared }) => {
        seen.push({ ...shared.confirmed });
        return { text: "ok", confirmed: {} };
      },
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    // 进程 A：suspend
    const mastraA = buildMastra();
    const runA = await mastraA.getWorkflow(ROUTER_WORKFLOW_ID).createRun();
    const rcA = new RequestContext();
    rcA.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors: baseExecutors, llmCaller: llm }));
    const r1 = await runA.start({ inputData: { text: "..." }, requestContext: rcA });
    expect(r1.status).toBe("suspended");
    const persistedRunId = runA.runId;

    // 进程 B：完全新的 mastra 实例（共享同一个 in-mem workflowRows store mock）
    const mastraB = buildMastra();
    const runB = await mastraB.getWorkflow(ROUTER_WORKFLOW_ID).createRun({ runId: persistedRunId });
    const rcB = new RequestContext();
    rcB.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors: baseExecutors, llmCaller: llm, runId: persistedRunId }));
    const r2 = await runB.resume({
      resumeData: { decision: { kind: "candidate-chosen", candidateId: "record:abc" } },
      requestContext: rcB,
    });
    expect(r2.status).toBe("success");
    expect(seen).toEqual([{ resolvedRecord: { id: "record:abc", label: "张三 / DEV-1" } }]);
  });

  test("跨进程 resume 后继续使用暂停前持久化的用户上下文", async () => {
    const originalContext: AiContextSnapshot = {
      route: { screen: "editor", workbookId: "workbook:demo", sheetId: "sheet:items" },
      workbook: { id: "workbook:demo", name: "巡检工作簿" },
      sheet: { id: "sheet:items", label: "事项表", tableName: "ent_items" },
      selectedRow: { id: "ent_items:abc", label: "张三 / DEV-1", visibleValues: { name: "张三" } },
      contextHint: "事项表 / 张三 / DEV-1",
    };
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"a"},{"category":"dashboard","taskText":"b"}]`;
    const seenContexts: AiContextSnapshot[] = [];
    const executors: SubAgentExecutors = {
      navigation: async () => ({
        text: "",
        confirmed: {},
        suspend: { kind: "ambiguous", candidates: [{ id: "record:abc", label: "张三 / DEV-1" }] },
      }),
      dashboard: async ({ shared }) => {
        seenContexts.push(shared.userContext);
        return { text: "ok", confirmed: {} };
      },
      "row-analysis": async () => ({ text: "", confirmed: {} }),
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    const mastraA = buildMastra();
    const runA = await mastraA.getWorkflow(ROUTER_WORKFLOW_ID).createRun();
    const rcA = new RequestContext();
    rcA.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm, userContext: originalContext }));
    const r1 = await runA.start({ inputData: { text: "..." }, requestContext: rcA });
    expect(r1.status).toBe("suspended");

    const mastraB = buildMastra();
    const runB = await mastraB.getWorkflow(ROUTER_WORKFLOW_ID).createRun({ runId: runA.runId });
    const rcB = new RequestContext();
    rcB.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm, runId: runA.runId, userContext: emptyContext }));
    const r2 = await runB.resume({
      resumeData: { decision: { kind: "candidate-chosen", candidateId: "record:abc" } },
      requestContext: rcB,
    });

    expect(r2.status).toBe("success");
    expect(seenContexts).toEqual([originalContext]);
  });

  test("旧版本快照 plan 携带 claim-analysis 类目：resume 后归一化路由到 row-analysis", async () => {
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"找记录"},{"category":"row-analysis","taskText":"分析该行"}]`;
    const calls: string[] = [];
    const executors: SubAgentExecutors = {
      navigation: async () => ({
        text: "",
        confirmed: {},
        suspend: { kind: "ambiguous", candidates: [{ id: "record:abc", label: "记录 A" }] },
      }),
      dashboard: async () => ({ text: "", confirmed: {} }),
      "row-analysis": async ({ taskText }) => {
        calls.push(taskText);
        return { text: "行分析结果", confirmed: {} };
      },
      chitchat: async () => ({ text: "", confirmed: {} }),
    };

    const mastra = buildMastra();
    const run = await mastra.getWorkflow(ROUTER_WORKFLOW_ID).createRun();
    const rc = new RequestContext();
    rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm }));
    const r1 = await run.start({ inputData: { text: "..." }, requestContext: rc });
    expect(r1.status).toBe("suspended");

    // 直接改存储层快照，模拟旧版本写出的 plan（claim-analysis 是旧类目名）
    const stored = workflowRows.get(run.runId);
    const value = stored?.state.value as { plan: Array<{ category: string }> } | undefined;
    value!.plan[1].category = "claim-analysis";

    const rc2 = new RequestContext();
    rc2.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: llm, runId: run.runId }));
    const resumed = await run.resume({
      resumeData: { decision: { kind: "candidate-chosen", candidateId: "record:abc" } },
      requestContext: rc2,
    });

    expect(resumed.status).toBe("success");
    expect(calls).toEqual(["分析该行"]);
  });
});


test("LCA07：研究暂停跨进程恢复重新开窗口，快照不含证据文本和会话", async () => {
  workflowRows.clear();
  const { makeResearchExecutor } = await import("../agents/research-agent");
  let revision = "1";
  let opens = 0;
  const prompts: string[] = [];
  const resource = { id: "resource_item:one", workspaceId: "ws_demo", resourceType: "generic_note", title: "当前私有材料", summary: "meta",
    evidence: [{ order: 0, text: "PRIVATE-CURRENT-CANARY", sourceUrl: "", sourceTitle: "", capturedAt: new Date().toISOString() }],
    sourceUrl: "", tags: [], structuredPayload: {}, quality: "user-confirmed", createdAt: "", updatedAt: "" } as const;
  const research = makeResearchExecutor({ resolveWorkspaceId: async () => "ws_demo",
    searchResources: async () => ({ status: "candidates", indexStatus: "index-disabled", queryText: "合同", results: [{ resource: { ...resource, evidence: [...resource.evidence], tags: [] }, score: .4, vectorScore: 0, keywordScore: 0, qualityScore: 0, recencyScore: 0 }] }),
    loadResource: async () => ({ ...resource, evidence: [...resource.evidence], tags: [] }),
    answerModel: async p => { prompts.push(p); return "合法资料分析 [1]"; } });
  const executor = async () => ({ text: "", confirmed: {} });
  const executors: SubAgentExecutors = { navigation: executor, dashboard: executor, "claim-analysis": executor, chitchat: executor, "resource-retrieval": research };
  const events: unknown[] = [];
  const openContentSession = async () => {
    opens++;
    return { kind: "ready" as const, namespace: "main", database: "content", entitlementRevision: revision, digest: "digest",
      leaseEndSeconds: Date.now()/1000 + 300, session: { query: async () => [[]] } as never, close: async () => {} };
  };
  const context = () => { const rc = new RequestContext(); rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: async () => "[]",
    planOverride: [{ category: "resource-retrieval", taskText: "合同" }], openContentSession, onSuspend: e => events.push(e) })); return rc; };
  const run = await buildMastra().getWorkflow(ROUTER_WORKFLOW_ID).createRun({ runId: "lca07-restart" });
  expect((await run.start({ inputData: { text: "合同" }, requestContext: context() })).status).toBe("suspended");
  expect(JSON.stringify(workflowRows.get("lca07-restart"))).not.toContain("PRIVATE-CURRENT-CANARY");
  expect(JSON.stringify(workflowRows.get("lca07-restart"))).not.toContain("surrealSession");
  revision = "2";
  const resumed = await buildMastra().getWorkflow(ROUTER_WORKFLOW_ID).createRun({ runId: "lca07-restart" });
  expect((await resumed.resume({ resumeData: { decision: { kind: "resource-candidates-chosen", resourceIds: [resource.id] } }, requestContext: context() })).status).toBe("suspended");
  expect(events.at(-1)).toMatchObject({ kind: "authorization_changed" });
  expect(prompts).toEqual([]);
  expect((await resumed.resume({ resumeData: { decision: { kind: "research-continue-current" } }, requestContext: context() })).status).toBe("success");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("PRIVATE-CURRENT-CANARY");
  const persisted = JSON.stringify(workflowRows.get("lca07-restart"));
  expect(persisted).not.toContain("PRIVATE-CURRENT-CANARY");
  expect(persisted).not.toContain("surrealSession");
  expect(opens).toBe(3);
});


test("PG-1：真实持久化快照经 loadSuspendedRunDecision 还原 await-write-confirm 决策卡", async () => {
  workflowRows.clear();
  const { loadSuspendedRunDecision } = await import("../../../src/ai/suspend-recovery");
  const proposal = {
    type: "record-write-proposal" as const,
    operation: "create" as const,
    sheetId: "sheet:tasks",
    proposals: [
      { field: "task_name", currentValue: null, suggestedValue: "补充送货签收单", basis: "材料记录标记为缺失", confidence: "high" as const },
    ],
  };
  const executors: SubAgentExecutors = {
    navigation: async () => ({ text: "", confirmed: {} }),
    dashboard: async () => ({ text: "", confirmed: {} }),
    "row-analysis": async () => ({
      text: "已生成待办写入提案，等待确认。",
      confirmed: {},
      suspend: { kind: "await-write-confirm", intent: proposal },
    }),
    chitchat: async () => ({ text: "", confirmed: {} }),
  };
  const run = await buildMastra().getWorkflow(ROUTER_WORKFLOW_ID).createRun();
  const rc = new RequestContext();
  rc.set(ROUTER_RUNTIME_KEY, makeRuntime({ executors, llmCaller: async () => "[]",
    planOverride: [{ category: "row-analysis", taskText: "提出补全建议" }] }));
  expect((await run.start({ inputData: { text: "提出补全建议" }, requestContext: rc })).status).toBe("suspended");

  // 模拟 recover 端点：用调用者 session 读 workflow_run 行 → 还原 suspend 决策载荷。
  const stored = workflowRows.get(run.runId)!;
  const session = {
    query: async (sql: string, params?: Record<string, unknown>) =>
      sql.includes("FROM workflow_run") && params?.runId === run.runId ? [[stored]] : [[]],
  };
  const decision = await loadSuspendedRunDecision(session as never, run.runId);

  expect(decision?.status).toBe("suspended");
  expect(decision?.suspended).toMatchObject({ kind: "await-write-confirm", runId: run.runId, intent: proposal });
  expect(WorkflowSuspendedEventSchema.safeParse(decision?.suspended).success).toBe(true);
});
