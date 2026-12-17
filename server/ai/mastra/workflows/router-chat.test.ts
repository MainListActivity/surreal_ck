import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { describe, expect, test } from "bun:test";
import { NotAllowedError } from "surrealdb";
import { Mastra } from "@mastra/core";
import { InMemoryStore } from "@mastra/core/storage";
import { Agent } from "@mastra/core/agent";
import { runRouterChat, type RouterChatStreamPusher } from "./router-chat";
import { makeAgentExecutor } from "./agent-executor";
import { createRouterWorkflow, ROUTER_WORKFLOW_ID, type SubAgentExecutor, type SubAgentExecutors } from "./router-workflow";
const NO_PROPOSAL = { code: "noProposal" } as const;
import type { RouterLlmCaller } from "./router-classifier";
import type { AiContextSnapshot } from "@surreal-ck/shared";

const ctx: AiContextSnapshot = {
  route: { screen: "home" },
  workbook: null,
  sheet: null,
  selectedRow: null,
  contextHint: "",
};

// 这些端到端测试用 planOverride / 自定义 executor，不真正跑 tool，因此 session 仅需占位。
const fakeSession = { query: async () => [] } as never;

function streamingExecutor(chunks: string[]): SubAgentExecutor {
  return async ({ taskText: _taskText, shared: _shared }) => {
    return { text: chunks.join(""), confirmed: {}, deltas: chunks };
  };
}

function makeExecutors(overrides: Partial<SubAgentExecutors> = {}): SubAgentExecutors {
  const empty: SubAgentExecutor = async () => ({ text: "", confirmed: {} });
  return {
    navigation: empty,
    dashboard: empty,
    "row-analysis": empty,
    chitchat: empty,
    ...overrides,
  };
}

function makeMastra() {
  return new Mastra({
    storage: new InMemoryStore(),
    workflows: { [ROUTER_WORKFLOW_ID]: createRouterWorkflow() },
  });
}

describe("runRouterChat 端到端", () => {
  test.each([
    { uiLocale: "en" as const, hint: "English", text: "总结本页，用日语回答。" },
    { uiLocale: "zh" as const, hint: "Simplified Chinese", text: "Summarize this page in English." },
    { uiLocale: "zh" as const, hint: "Simplified Chinese", text: "How many records are visible?" },
    { uiLocale: "en" as const, hint: "English", text: "?" },
    { uiLocale: "en" as const, hint: "English", text: "总结本页。" },
    { uiLocale: undefined, hint: "Simplified Chinese", text: "Summarize this page in Arabic." },
    { uiLocale: undefined, hint: "Simplified Chinese", text: "Summarize this page." },
  ])("把原始请求和输出语言软偏好传到模型：$text", async ({ uiLocale, hint, text }) => {
    const captured: { system?: string; user?: string } = {};
    const agent = {
      async stream(messages: { content: string }[], options: { system: string }) {
        captured.user = messages[0]?.content;
        captured.system = options.system;
        return { fullStream: (async function* () {})(), text: Promise.resolve("Result [1]") };
      },
    } as unknown as Agent;
    const result = await runRouterChat({
      mastra: makeMastra(),
      text,
      userContext: { ...ctx, uiLocale },
      surrealSession: fakeSession,
      executors: makeExecutors({ chitchat: makeAgentExecutor(agent) }),
      llmCaller: async () => '[{"category":"chitchat","taskText":"Summarize page"}]',
      streamId: "output-language",
    });
    expect(captured.user).toContain(text);
    expect(captured.system).toContain("Follow any explicit output-language instruction");
    expect(captured.system).toContain("Keep quotations, citation titles, and identifiers in their original form.");
    expect(captured.system).toContain("answer a question written in English in English");
    expect(captured.system).toContain(`If the request has no clear language, default to ${hint}`);
    expect(captured.system).toContain("independently of routed subtasks, earlier answers");
    expect(result.finalText).toBe("Result [1]");
  });

  test("选中记录的摘要与关联资源 citation 到达最终用户消息", async () => {
    const mastra = makeMastra();
    const userContext: AiContextSnapshot = {
      route: { screen: "editor", workbookId: "workbook:inspection", sheetId: "sheet:devices" },
      workbook: { id: "workbook:inspection", name: "巡检台账" },
      sheet: { id: "sheet:devices", label: "设备", tableName: "ent_devices" },
      selectedRow: {
        id: "ent_devices:pump-7",
        label: "冷却泵 7 号",
        visibleValues: { last_reading: 42, check_status: "待复核", evidence_status: "待补充" },
      },
      contextHint: "设备 / 冷却泵 7 号",
    };
    const executors = makeExecutors({
      "row-analysis": async ({ taskText, shared }) => {
        expect(taskText).toBe("生成当前记录的巡检摘要");
        expect(shared.userContext.selectedRow?.id).toBe("ent_devices:pump-7");
        return {
          text: "上次读数 42；复核状态为待复核；材料待补充。规程依据见 [1]。",
          confirmed: {},
          citations: [{
            index: 1,
            resourceId: "resource_item:manual",
            title: "巡检规程",
            sourceUrl: "https://example.com/manual",
          }],
        };
      },
    });
    const done: Array<{ content: string; citationTitle?: string }> = [];

    const result = await runRouterChat({
      mastra,
      text: "生成当前记录的巡检摘要",
      userContext,
      surrealSession: fakeSession,
      executors,
      llmCaller: async () => "不应调用",
      planOverride: [{ category: "row-analysis", taskText: "生成当前记录的巡检摘要" }],
      streamId: "summary-with-citation",
      pushChunk: (event) => {
        if (event.type !== "done") return;
        done.push({ content: event.message.content, citationTitle: event.message.citations?.[0]?.title });
      },
    });

    expect(result.status).toBe("success");
    expect(done).toEqual([{
      content: "上次读数 42；复核状态为待复核；材料待补充。规程依据见 [1]。",
      citationTitle: "巡检规程",
    }]);
  });

  test("流式 executor 同时返回 deltas 时只投递一次，合法的连续同文片段不丢", async () => {
    const received: string[] = [];
    const chunks = ["看", "看", "结果"];
    const result = await runRouterChat({
      mastra: makeMastra(),
      text: "看看结果",
      userContext: ctx,
      surrealSession: fakeSession,
      executors: makeExecutors({
        "row-analysis": async ({ onDelta }) => {
          for (const chunk of chunks) onDelta?.(chunk);
          return { text: chunks.join(""), confirmed: {}, deltas: chunks };
        },
      }),
      planOverride: [{ category: "row-analysis", taskText: "看看结果" }],
      llmCaller: async () => "不应调用",
      streamId: "stream-and-return",
      pushChunk: (e) => {
        if (e.type === "delta") received.push(e.text);
      },
    });
    expect(received).toEqual(chunks);
    expect(result.finalText).toBe("看看结果");
  });

  test("单意图 navigation：聚合 streamId 上的 delta，并最后给一个 done", async () => {
    const mastra = makeMastra();
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"打开工作簿"}]`;
    const executors = makeExecutors({
      navigation: streamingExecutor(["已", "找到", "工作簿"]),
    });
    const events: Array<{ type: string; text?: string; finalText?: string }> = [];
    const pushChunk: RouterChatStreamPusher = (e) => {
      if (e.type === "delta") events.push({ type: "delta", text: e.text });
      else if (e.type === "done") events.push({ type: "done", finalText: e.message.content });
    };

    const result = await runRouterChat({
      mastra,
      text: "打开工作簿",
      userContext: ctx,
      surrealSession: fakeSession,
      executors,
      llmCaller: llm,
      streamId: "s1",
      pushChunk,
    });

    expect(events.filter((e) => e.type === "delta").map((e) => e.text)).toEqual(["已", "找到", "工作簿"]);
    expect(events.find((e) => e.type === "done")?.finalText).toBe("已找到工作簿");
    expect(result.runId).toBeDefined();
    expect(result.finalText).toBe("已找到工作簿");
  });

  test("LLM 解析失败时仍能跑完 chitchat fallback 并 done", async () => {
    const mastra = makeMastra();
    const llm: RouterLlmCaller = async () => "garbage";
    const executors = makeExecutors({
      chitchat: streamingExecutor(["你好～"]),
    });
    const events: string[] = [];
    const pushChunk: RouterChatStreamPusher = (e) => {
      if (e.type === "done") events.push(e.message.content);
    };

    await runRouterChat({
      mastra,
      text: "在吗",
      userContext: ctx,
      surrealSession: fakeSession,
      executors,
      llmCaller: llm,
      streamId: "s2",
      pushChunk,
    });

    expect(events).toEqual(["你好～"]);
  });

  test("指定资源搜索计划时跳过 LLM 分类并确定性进入 ResourceAgent", async () => {
    const mastra = makeMastra();
    let llmCalled = false;
    const llm: RouterLlmCaller = async () => {
      llmCalled = true;
      return `[{"category":"chitchat","taskText":"不应执行"}]`;
    };
    const seenTaskTexts: string[] = [];
    const executors = makeExecutors({
      "resource-retrieval": async ({ taskText }) => {
        seenTaskTexts.push(taskText);
        return { text: "资源答案", confirmed: {} };
      },
      chitchat: async () => ({ text: "错误路径", confirmed: {} }),
    });
    const doneMessages: string[] = [];

    await runRouterChat({
      mastra,
      text: "帮我找设备故障相关资料",
      userContext: ctx,
      surrealSession: fakeSession,
      executors,
      llmCaller: llm,
      streamId: "s-resource",
      pushChunk: (e) => {
        if (e.type === "done") doneMessages.push(e.message.content);
      },
      planOverride: [{ category: "resource-retrieval", taskText: "帮我找设备故障相关资料" }],
    });

    expect(llmCalled).toBe(false);
    expect(seenTaskTexts).toEqual(["帮我找设备故障相关资料"]);
    expect(doneMessages).toEqual(["资源答案"]);
  });

  test("两步 plan：deltas 按步骤顺序串起来", async () => {
    const mastra = makeMastra();
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"a"},{"category":"chitchat","taskText":"b"}]`;
    const executors = makeExecutors({
      navigation: streamingExecutor(["A1", "A2"]),
      chitchat: streamingExecutor(["B1"]),
    });
    const deltas: string[] = [];
    const pushChunk: RouterChatStreamPusher = (e) => {
      if (e.type === "delta") deltas.push(e.text);
    };

    await runRouterChat({
      mastra,
      text: "复合任务",
      userContext: ctx,
      surrealSession: fakeSession,
      executors,
      llmCaller: llm,
      streamId: "s3",
      pushChunk,
    });

    expect(deltas).toEqual(["A1", "A2", "B1"]);
  });

  test("progress：开始时推 routing，每步前推 agent-step，runId 一致", async () => {
    const mastra = makeMastra();
    const llm: RouterLlmCaller = async () =>
      `[{"category":"navigation","taskText":"a"},{"category":"chitchat","taskText":"b"}]`;
    const executors = makeExecutors({
      navigation: streamingExecutor(["x"]),
      chitchat: streamingExecutor(["y"]),
    });
    const progressEvents: Array<{ kind: string; runId: string; agentName?: string }> = [];

    await runRouterChat({
      mastra,
      text: "复合任务",
      userContext: ctx,
      surrealSession: fakeSession,
      executors,
      llmCaller: llm,
      streamId: "s4",
      pushChunk: () => {},
      pushProgress: (e) => progressEvents.push(e as never),
    });

    const kinds = progressEvents.map((e) => e.kind);
    expect(kinds[0]).toBe("routing");
    const agentSteps = progressEvents.filter((e) => e.kind === "agent-step");
    expect(agentSteps.map((e) => e.agentName)).toEqual(["navigationAgent", "chitchatAgent"]);
    const runIds = new Set(progressEvents.map((e) => e.runId));
    expect(runIds.size).toBe(1);
  });

  test("workflow 失败时抛出可读的底层错误，而不是 [object Object]", async () => {
    const mastra = makeMastra();
    const executors = makeExecutors({
      navigation: async () => {
        throw new Error("navigation blew up");
      },
    });

    await expect(
      runRouterChat({
        mastra,
        text: "打开工作簿",
        userContext: ctx,
        surrealSession: fakeSession,
        executors,
        llmCaller: async () => `[{"category":"navigation","taskText":"a"}]`,
        streamId: "err-readable",
        pushChunk: () => {},
      }),
    ).rejects.toThrow(/navigation blew up/);
  });

  test("Mastra storage 收到 workflow run 快照（验证走的是真正的 workflow 引擎）", async () => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({
      storage,
      workflows: { [ROUTER_WORKFLOW_ID]: createRouterWorkflow() },
    });
    const llm: RouterLlmCaller = async () =>
      `[{"category":"chitchat","taskText":"hi"}]`;
    const executors = makeExecutors({ chitchat: streamingExecutor(["你好"]) });

    await runRouterChat({
      mastra,
      text: "hi",
      userContext: ctx,
      surrealSession: fakeSession,
      executors,
      llmCaller: llm,
      streamId: "s5",
      pushChunk: () => {},
    });

    const workflowsStore = await storage.getStore("workflows");
    expect(workflowsStore).toBeDefined();
    const runs = await workflowsStore!.listWorkflowRuns({ workflowName: ROUTER_WORKFLOW_ID });
    expect(runs.runs.length).toBeGreaterThan(0);
  });
});

// ─── def-row-analysis-no-proposal 工作流级回归 ──────────────────────────────

const rowAnalysisContext: AiContextSnapshot = {
  route: { screen: "editor", workbookId: "workbook:inspection", sheetId: "sheet:devices" },
  workbook: { id: "workbook:inspection", name: "巡检台账" },
  sheet: { id: "sheet:devices", label: "设备", tableName: "ent_devices" },
  selectedRow: {
    id: "ent_devices:pump-7",
    label: "冷却泵 7 号",
    visibleValues: { last_checked_at: "2026-09-01", check_status: "待复核" },
  },
  contextHint: "设备 / 冷却泵 7 号",
};

/** 与 MastraModelOutput.fullStream 同形状（payload 包裹）的最小 fake agent。 */
function fakeStreamAgent(chunks: unknown[]): Agent {
  return {
    async stream() {
      return {
        fullStream: (async function* () {
          for (const chunk of chunks) yield chunk;
        })(),
        text: Promise.resolve(""),
      };
    },
  } as unknown as Agent;
}

const rowAnalysisPlan = [{ category: "row-analysis" as const, taskText: "分析当前记录" }];

// 生产 fv02-2 形态：全部产出落在 reasoning 通道，零可见文本、零工具调用。
const reasoningOnlyChunks = [
  { type: "reasoning-start", payload: { id: "r1" } },
  { type: "reasoning-delta", payload: { id: "r1", text: "先看字段定义和当前值……" } },
  { type: "reasoning-end", payload: { id: "r1" } },
  { type: "finish", payload: { finishReason: "stop" } },
];

describe("行分析 reasoning-only / 流中断的工作流级回归（def-row-analysis-no-proposal）", () => {
  test("reasoning-only 输出：done 消息是契约化 no-proposal 显式态，不是「我没有生成有效回复。」", async () => {
    const mastra = makeMastra();
    const executors = makeExecutors({
      "row-analysis": makeAgentExecutor(fakeStreamAgent(reasoningOnlyChunks), {
        noOutputNotice: NO_PROPOSAL,
      }),
    });
    const done: unknown[] = [];

    const result = await runRouterChat({
      mastra,
      text: "分析当前记录",
      userContext: rowAnalysisContext,
      surrealSession: fakeSession,
      executors,
      llmCaller: async () => "不应调用",
      planOverride: rowAnalysisPlan,
      streamId: "row-no-proposal",
      pushChunk: (e) => {
        if (e.type === "done") done.push(e.message.replyParts);
      },
    });

    expect(result.status).toBe("success");
    expect(done).toEqual([[NO_PROPOSAL]]);
    expect(result.finalText.trim()).toBe("");
  });

  test("纯空白流：工作流结束并发布契约 no-proposal done", async () => {
    const done: unknown[] = [];
    const result = await runRouterChat({
      mastra: makeMastra(),
      text: "分析当前记录",
      userContext: rowAnalysisContext,
      surrealSession: fakeSession,
      executors: makeExecutors({
        "row-analysis": makeAgentExecutor(fakeStreamAgent([
          { type: "text-delta", payload: { text: "\n\n" } },
        ]), { noOutputNotice: NO_PROPOSAL }),
      }),
      llmCaller: async () => "不应调用",
      planOverride: rowAnalysisPlan,
      streamId: "row-whitespace",
      pushChunk: (e) => { if (e.type === "done") done.push(e.message.replyParts); },
    });
    expect(result.status).toBe("success");
    expect(result.finalText.trim()).toBe("");
    expect(done).toEqual([[NO_PROPOSAL]]);
  });

  test("流中途错误：run 以明确错误态失败（可读中断信息），不静默变成空回复", async () => {
    const mastra = makeMastra();
    const executors = makeExecutors({
      "row-analysis": makeAgentExecutor(fakeStreamAgent([
        ...reasoningOnlyChunks.slice(0, 3),
        { type: "text-start", payload: { id: "t1" } },
        { type: "text-delta", payload: { id: "t1", text: "正在核对字段定义" } },
        { type: "error", payload: { error: new Error("internal-ai-provider-stream-failed") } },
      ])),
    });
    const done: string[] = [];

    await expect(runRouterChat({
      mastra,
      text: "分析当前记录",
      userContext: rowAnalysisContext,
      surrealSession: fakeSession,
      executors,
      llmCaller: async () => "不应调用",
      planOverride: rowAnalysisPlan,
      streamId: "row-stream-error",
      pushChunk: (e) => {
        if (e.type === "done") done.push(e.message.content);
      },
    })).rejects.toThrow(/生成流中断/);

    expect(done).toEqual([]);
  });
});

describe("权限拒绝不拖垮 Router（#593 的拒绝/超时对照，单步 plan）", () => {
  function run(message: string | Error, fallback: SubAgentExecutor) {
    return runRouterChat({
      mastra: makeMastra(), text: "打开工作簿", userContext: ctx, surrealSession: fakeSession,
      executors: makeExecutors({ navigation: async () => { throw typeof message === "string" ? new Error(message) : message; }, chitchat: fallback }),
      llmCaller: async () => "不应分类", planOverride: [{ category: "navigation", taskText: "打开工作簿" }], streamId: "denied",
    });
  }

  test("拒绝触发一次无业务连接的 chitchat，不需要下一步预排 chitchat", async () => {
    let calls = 0;
    const result = await run("IAM error: Not enough permissions to perform this action", async (input) => {
      calls++;
      expect(input.surrealSession).toBeUndefined();
      expect(input.openContentSession).toBeUndefined();
      expect(input.originalRequest).toBeUndefined();
      expect(input.shared.confirmed).toEqual({});
      return { text: "当前账号没有该权限", confirmed: {} };
    });
    expect(calls).toBe(1);
    expect(result.status).toBe("success");
    expect(result.finalText).toContain("没有该权限");
  });

  test("SDK NotAllowed/Auth 按子类区分：权限不足降级，过期凭证不降级", async () => {
    let calls = 0;
    const fallback = async () => { calls++; return { confirmed: {}, text: "没有权限" }; };
    const denied = (subkind: string) => new NotAllowedError({
      kind: "NotAllowed", message: "database error",
      details: { kind: "Auth", details: { kind: subkind, details: { actor: "test", action: "read", resource: "fixture" } } },
    });
    expect((await run(denied("NotAllowed"), fallback)).status).toBe("success");
    await expect(run(denied("TokenExpired"), fallback)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  test("真实 Mastra tool-error 流经 agent-executor：仅工具和模型使用隔离假数据", async () => {
    // @ts-expect-error 安装版本 Mastra 1.36.0 的官方测试入口未提供声明
    const { MastraLanguageModelV2Mock } = await import("@mastra/core/test-utils/llm-mock");
    let modelCalls = 0, toolCalls = 0, fallbackCalls = 0;
    const model = new MastraLanguageModelV2Mock({
      doStream: async () => {
        const first = ++modelCalls === 1;
        return { stream: new ReadableStream({ start(c) {
          c.enqueue({ type: "stream-start", warnings: [] });
          if (first) c.enqueue({ type: "tool-call", toolCallId: "fixture", toolName: "readFixture", input: "{}" });
          c.enqueue({ type: "finish", finishReason: first ? "tool-calls" : "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
          c.close();
        } }), rawCall: { rawPrompt: null, rawSettings: {} }, warnings: [] };
      },
    });
    const agent = new Agent({ id: "denial-fixture", name: "denial-fixture", instructions: "读取测试数据。", model,
      tools: { readFixture: createTool({ id: "readFixture", description: "测试数据", inputSchema: z.object({}), execute: async () => {
        toolCalls++;
        throw new NotAllowedError({ kind: "NotAllowed", message: "opaque fixture",
          details: { kind: "Auth", details: { kind: "NotAllowed", details: { actor: "fixture", action: "read", resource: "fixture" } } } });
      } }) },
    });
    const result = await runRouterChat({
      mastra: makeMastra(), text: "查看测试数据", userContext: ctx, surrealSession: fakeSession,
      executors: makeExecutors({ navigation: makeAgentExecutor(agent), chitchat: async () => {
        fallbackCalls++; return { text: "没有权限", confirmed: {} };
      } }), llmCaller: async () => "不应分类", planOverride: [{ category: "navigation", taskText: "查看测试数据" }], streamId: "real-agent-denial",
    });
    expect(result.status).toBe("success");
    expect(result.finalText).toContain("没有权限");
    expect(toolCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
  });

  test("独立的 chitchat 服务故障不伪造成成功，也不再次递归兜底", async () => {
    let calls = 0;
    await expect(run("IAM error: Not enough permissions", async () => { calls++; throw new Error("model offline"); })).rejects.toThrow();
    expect(calls).toBe(1);
  });

  for (const message of ["socket timeout after 30s", "IAM error: Session expired", "upstream permission denied"]) {
    test(`非数据权限错误不降级：${message}`, async () => {
      let calls = 0;
      await expect(run(message, async () => { calls++; return { text: "", confirmed: {} }; })).rejects.toThrow();
      expect(calls).toBe(0);
    });
  }
});
