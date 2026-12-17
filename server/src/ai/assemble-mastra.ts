import type { AiReplyPart } from "@surreal-ck/shared/ai-reply";
import { inInternalStage, internalScope } from "../internal-ai/context";
/**
 * 生产 Mastra 装配：把 5 agents、llmCaller、SubAgentExecutors、per-run Mastra
 * 串成 ChatRunner / ChatResumer，供 createAiChatService 注入。
 *
 * 关键决策（与 D1 收口对齐）：
 *   - 每 run 一个 Mastra 实例：startChat/resumeChat 内 new Mastra({ storage: SurrealMastraStore(()=>session) })，
 *     resolver 闭包绑死本 run 的 surrealSession，零并发串台风险。
 *   - llmCaller 复用 chitchat agent 的 model：agent.generate(buildRouterPrompt(text)) → text。
 */

import type { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import { createChitchatAgent } from "../../ai/mastra/agents/chitchat-agent";
import { createRowAnalysisAgent } from "../../ai/mastra/agents/row-analysis-agent";
import { createDashboardAgent } from "../../ai/mastra/agents/dashboard-agent";
import {
  answerSelectedResourceIds,
  makeResourceRetrievalExecutor,
  type ResourceRetrievalExecutorDeps,
} from "../../ai/mastra/agents/resource-agent";
import {
  makeResearchExecutor,
  createResearchAgent,
  type ResearchExecutorDeps,
  type ResearchAnswerModel,
} from "../../ai/mastra/agents/research-agent";
import { createResourceSearchService } from "../resources/resource-search";
import type { EmbeddingProvider } from "../resources/research-save";
import { createNavigationAgent } from "../../ai/mastra/agents/navigation-agent";
import type { AiSettings } from "../../ai/mastra/agents/model-config";
import { initMastraForCurrentUser } from "../../ai/mastra";
import { makeAgentExecutor } from "../../ai/mastra/workflows/agent-executor";
import { runRouterChat as defaultRunRouterChat, type RunRouterChatInput } from "../../ai/mastra/workflows/router-chat";
import type { RouterLlmCaller } from "../../ai/mastra/workflows/router-classifier";
import {
  ROUTER_RUNTIME_KEY,
  ROUTER_WORKFLOW_ID,
  type RouterRuntime,
  type OpenContentResearchSession,
  type SubAgentExecutors,
} from "../../ai/mastra/workflows/router-workflow";
import { setExecutionContext } from "../../ai/mastra/execution-context";
import { RequestContext } from "@mastra/core/request-context";
import type { Surreal } from "surrealdb";
import { callerRunDiagnostics, sessionForPhase } from "./caller-session";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import { buildWorkflowRunTerminalAlert } from "./run-terminal-alert";
import { AiRunCancelledError, firstAbortOf } from "./run-diagnostics";
import type { DecisionCaller } from "../../ai/decision/model";
import type { ChatRunner, ChatResumer } from "./chat-service";
import type { SearchContentResponse } from "@surreal-ck/shared/platform-content";
import type { ResourceCitationDTO } from "@surreal-ck/shared";
import type { ContentResearchSessionFactory } from "../research/window";

/**
 * 把一个已构造好的 Mastra Agent 适配成 RouterLlmCaller：
 *   prompt → agent.generate（内部活动关闭自动重试）→ response.text
 *
 * classifier 内部已对返回文本做 JSON.parse + zod 校验，解析失败兜底 chitchat plan，
 * 所以这里只关心「把 prompt 喂进去、把 text 拿出来」，不解析、不重试。
 */
export function buildRouterLlmCaller(agent: Agent, stage = "llm-classify"): RouterLlmCaller {
  return async (prompt: string, opts?: { signal?: AbortSignal }): Promise<string> => {
    const response = await inInternalStage(stage, () => agent.generate(prompt, {
      ...(opts?.signal ? { abortSignal: opts.signal } : {}),
      ...(internalScope() ? { modelSettings: { maxRetries: 0 } } : {}),
    }));
    return response.text ?? "";
  };
}

export type AssembleAgents = {
  navigationAgent: Agent;
  dashboardAgent: Agent;
  rowAnalysisAgent: Agent;
  chitchatAgent: Agent;
};

export type AssembleExecutorDeps = {
  /** 资源检索 executor 的外部依赖（搜索 / workspace 解析 / 研究 session）。未提供则不挂 resource-retrieval。 */
  resource?: ResourceRetrievalExecutorDeps;
  /** LCA06：授权研究 executor 依赖（联合平台授权语料 + 工作区私有材料）。提供时优先于 resource。 */
  research?: ResearchExecutorDeps;
};

/**
 * RR-014 生产默认 resource deps：每次调用用 executor 透传进来的调用者 session
 * 现场构造检索服务——session 属于单个 run，deps 本身无状态、可在装配期共享。
 */
function createCallerSessionResourceDeps(
  embeddingProvider?: EmbeddingProvider,
  searchPlatformContent?: (input: Readonly<{ query: string; limit: number }>) => Promise<SearchContentResponse>,
): ResourceRetrievalExecutorDeps {
  function requireSession(session: Surreal | undefined): Surreal {
    if (!session) {
      throw new Error("resource-retrieval deps 缺少调用者 surrealSession（不存在 root/service 兜底）");
    }
    return session;
  }
  return {
    searchResources: (req, session) =>
      createResourceSearchService({ session: requireSession(session), embeddingProvider })
        .searchResources(req),
    createResearchSession: (req, session) =>
      createResourceSearchService({ session: requireSession(session) })
        .createResearchSession(req),
    searchPlatformContent,
  };
}

/** resume 决策（resource-candidates-chosen / manual-research-completed）的 citation 回答生成器。 */
function buildAnswerResourceSelection(session: Surreal): NonNullable<RouterRuntime["answerResourceSelection"]> {
  const service = createResourceSearchService({ session });
  return ({ resourceIds, taskText }) =>
    answerSelectedResourceIds({
      question: taskText,
      resourceIds,
      getResourceDetail: (req) => service.getResourceDetail(req),
    });
}

/**
 * 4 个基础 agent → makeAgentExecutor 闭包；可选 resource-retrieval 走专用 executor。
 * router-workflow 的 SubAgentExecutors 类型已声明 resource-retrieval 可选，未挂时
 * 路由到 resource-retrieval 的 plan 会抛 "缺少 ... executor"——所以接入资源能力前
 * 应让 classifier 不要产出该 category，或在装配时提供 resource deps。
 */
export function buildExecutors(agents: AssembleAgents, deps: AssembleExecutorDeps = {}): SubAgentExecutors {
  const executors: SubAgentExecutors = {
    navigation: makeAgentExecutor(agents.navigationAgent),
    dashboard: makeAgentExecutor(agents.dashboardAgent),
    // def-row-analysis-no-proposal：reasoning 模型可能只思考不落地。行分析是首值主路径，
    // 无可见产出时必须给出契约化的显式 no-proposal 态，不得退化成空回复。
    // FV06：显式改字段的只读轮无提案时，同一次请求内补一次强制提案（生成可确认的提案卡）。
    "row-analysis": makeAgentExecutor(agents.rowAnalysisAgent, {
      noOutputNotice: { code: "noProposal" },
      ensureExplicitEditProposal: true,
    }),
    chitchat: makeAgentExecutor(agents.chitchatAgent),
  };
  if (deps.research) {
    executors["resource-retrieval"] = makeResearchExecutor(deps.research);
  } else if (deps.resource) {
    executors["resource-retrieval"] = makeResourceRetrievalExecutor(deps.resource);
  }
  return executors;
}

// ─── createMastraRunner：把 ChatService 需要的 { runner, resumer } 装齐 ─────

export type CreateMastraRunnerOptions = {
  /** 模型 provider / model / apiKey 等；交给 model-config.buildModelConfig 用。 */
  settings?: AiSettings;
  /** 资源 executor 的外部依赖；默认 createCallerSessionResourceDeps（调用者 session 检索服务）。 */
  resource?: ResourceRetrievalExecutorDeps;
  /** 检索查询向量生成器（服务端持 key）；缺席时检索退化为关键词 + 索引状态推断。 */
  embeddingProvider?: EmbeddingProvider;
  /** 可选决策模型：意图分类的单意图捷径；缺席时纯 LLM 分类（生产由 TYPESAFE_API_KEY 装配）。 */
  decisionModel?: DecisionCaller;
  /** 决策置信度阈值；默认 router-classifier 内 0.75。 */
  jevConfidenceThreshold?: number;
  /** 平台已发布内容库的只读检索入口。 */
  searchPlatformContent?: ResourceRetrievalExecutorDeps["searchPlatformContent"];
  /** LCA06：为调用者开设 content_reader 研究窗口的工厂；注入后 resource-retrieval 走授权研究 executor。 */
  createContentResearchSession?: ContentResearchSessionFactory;
  /** LCA06：研究回答模型；默认用 settings 构造研究 agent。 */
  researchAnswerModel?: ResearchAnswerModel;

  // ── 以下注入点用于测试与未来替换；生产默认从 agents/index 装配 ──
  /** 默认：用 settings 构造 5 agents（含 resource agent）。 */
  buildAgents?: (settings: AiSettings) => AssembleAgents;
  /** 默认：复用 chitchat agent 的 model 作为 RouterLlmCaller。 */
  buildLlmCaller?: (agents: AssembleAgents) => RouterLlmCaller;
  /** 默认：每 run 一个 Mastra，storage resolver 闭包绑死当前 session + subject。 */
  buildMastra?: (surrealSession: Surreal, subject: string, assertWritable?: () => Promise<void>) => Mastra;
  /** 默认：真 runRouterChat。 */
  runRouterChat?: (input: RunRouterChatInput) => Promise<{ runId: string; finalText: string; status: "success" | "suspended" }>;
  /** 默认：真 Mastra resume（按 runId 找 workflow 并 run.resume）。 */
  resumeWorkflow?: (input: ResumeWorkflowInput) => Promise<{ runId: string; finalText: string; status: "success" | "suspended" | "cancelled" }>;
};

export type ResumeWorkflowInput = {
  signal?: AbortSignal;
  /** run 绝对期限（epoch ms）；诊断器折算剩余上界用。 */
  deadlineAt?: number;
  mastra: Mastra;
  runId: string;
  decision: import("@surreal-ck/shared").ResumeDecision;
  surrealSession: Surreal;
  executors: SubAgentExecutors;
  llmCaller: RouterLlmCaller;
  answerResourceSelection?: RouterRuntime["answerResourceSelection"];
  openContentSession?: OpenContentResearchSession;
  userContext: import("@surreal-ck/shared").AiContextSnapshot;
  streamId: string;
  pushChunk: NonNullable<RouterRuntime["pushChunk"]>;
  pushProgress: NonNullable<RouterRuntime["pushProgress"]>;
  onSuspend: NonNullable<RouterRuntime["onSuspend"]>;
};

const defaultBuildAgents: NonNullable<CreateMastraRunnerOptions["buildAgents"]> = (settings) => ({
  navigationAgent: createNavigationAgent(settings),
  dashboardAgent: createDashboardAgent(settings),
  rowAnalysisAgent: createRowAnalysisAgent(settings),
  chitchatAgent: createChitchatAgent(settings),
});

const defaultBuildLlmCaller: NonNullable<CreateMastraRunnerOptions["buildLlmCaller"]> = (agents) =>
  buildRouterLlmCaller(agents.chitchatAgent);

const defaultBuildMastra: NonNullable<CreateMastraRunnerOptions["buildMastra"]> = (session, subject, assertWritable) =>
  // PG-1：workflow/Mastra 存储读写记 persist 阶段——取消后仍允许派发
  // （被取消 run 的终态快照必须能落库），业务 query 则在取消后拒绝派发。
  initMastraForCurrentUser(() => ({ db: sessionForPhase(session, "persist"), subject }), {
    assertWritable,
    onTerminalRun: async (event) => {
      await deliverCompanyOpsAlert(buildWorkflowRunTerminalAlert(event));
    },
  });

/**
 * 默认 resume 实现：用 storage 校验 runId 是否已 suspended，然后 run.resume({ resumeData, requestContext })。
 * 与 legacy/services/ai-resume.ts 的差异：runtime 里**带上调用者 surrealSession**（D1-04 resume 用新 session）。
 */
const defaultResumeWorkflow: NonNullable<CreateMastraRunnerOptions["resumeWorkflow"]> = async (input) => {
  const wf = input.mastra.getWorkflow(ROUTER_WORKFLOW_ID);
  const storage = input.mastra.getStorage?.();
  const stored = await storage?.stores?.workflows?.getWorkflowRunById?.({
    workflowName: ROUTER_WORKFLOW_ID,
    runId: input.runId,
  });
  if (!stored) {
    return { runId: input.runId, finalText: "", status: "cancelled" };
  }
  const snapshot = (typeof stored.snapshot === "string"
    ? JSON.parse(stored.snapshot)
    : stored.snapshot) as {
    status?: string;
    result?: { finalText?: string; replyParts?: AiReplyPart[]; steps?: Array<{ citations?: ResourceCitationDTO[] }> };
  };
  // 同一决定可能因 HTTP/WS 断线被再次提交。已成功的持久化 run 是幂等权威：
  // 不再调用 resume，避免重新执行已经完成的步骤。但 RunBus 的终态缓存只保留
  // CHAT_STREAM_TERMINAL_RETENTION_MS，迟到的重连订阅拿不到历史 done——
  // 必须按持久化 result 重建并重新投递终态，否则新 stream 只剩心跳。
  if (snapshot.status === "success") {
    // 研究结果快照只允许元数据；旧版本快照也不重放平台证据。
    if ((snapshot.result?.steps ?? []).some(s => (s as { category?: string }).category === "resource-retrieval")) {
      const query = (snapshot.result?.steps ?? []).map(s => (s as { taskText?: string }).taskText ?? "").join("\n");
      input.onSuspend({ kind: "authorization_changed", runId: input.runId, query, restart: true });
      return { runId: input.runId, finalText: "", status: "suspended" };
    }
    const finalText = snapshot.result?.finalText ?? "";
    const citations = (snapshot.result?.steps ?? []).flatMap((s) => s.citations ?? []);
    input.pushChunk({
      streamId: input.streamId,
      type: "done",
      message: {
        id: crypto.randomUUID(),
        role: "assistant",
        content: finalText,
        replyParts: snapshot.result?.replyParts ?? (finalText ? undefined : [{ code: "noReply" }]),
        createdAt: new Date().toISOString(),
        context: input.userContext,
        citations: citations.length ? citations : undefined,
      },
      toolCalls: [],
    });
    return { runId: input.runId, finalText, status: "success" };
  }
  const run = await wf.createRun({ runId: input.runId });
  const requestContext = new RequestContext();
  const runtime: RouterRuntime = {
    userContext: input.userContext,
    surrealSession: input.surrealSession,
    executors: input.executors,
    llmCaller: input.llmCaller,
    streamId: input.streamId,
    runId: input.runId,
    pushChunk: input.pushChunk,
    pushProgress: input.pushProgress,
    onSuspend: input.onSuspend,
    answerResourceSelection: input.answerResourceSelection,
    openContentSession: input.openContentSession,
  };
  setExecutionContext(requestContext, { surrealSession: input.surrealSession });
  requestContext.set(ROUTER_RUNTIME_KEY, runtime);

  const abort = () => { void run.cancel().catch(() => undefined); };
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();

  // PG-1：与 runRouterChat 同一套诊断绑定——取消快照立刻可读，超时 fatal 优先透出。
  const diag = callerRunDiagnostics(input.surrealSession);
  diag?.bindRun({
    runId: input.runId,
    signal: firstAbortOf([input.signal, run.abortController.signal]),
    deadlineAt: input.deadlineAt,
    cancelRun: abort,
  });

  let result: Awaited<ReturnType<typeof run.resume>>;
  try {
    result = await run.resume({ resumeData: { decision: input.decision }, requestContext });
  } catch (error) {
    if (diag?.fatalError) throw diag.fatalError;
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", abort);
  }
  if (diag?.fatalError) throw diag.fatalError;
  if (result.status === "success") {
    const finalText = (result.result as { finalText?: string } | undefined)?.finalText ?? "";
    return { runId: input.runId, finalText, status: "success" };
  }
  // 与 start 路径同一防护：已取消的 run 不得按 suspended 回报——否则前端会渲染幽灵确认卡。
  if ((result.status as string) === "canceled" || diag?.aborted) {
    throw new AiRunCancelledError();
  }
  if (result.status === "suspended") {
    return { runId: input.runId, finalText: "", status: "suspended" };
  }
  return { runId: input.runId, finalText: "", status: "cancelled" };
};

/**
 * 把 5 agents、llmCaller、per-run Mastra、runRouterChat / resume 装成 { runner, resumer }。
 * 注入到 createAiChatService 即生产装配完成。
 *
 * 每 run 一个 Mastra（决策 #1）：runner/resumer 内每次 buildMastra(session)，resolver
 * 闭包绑死本 run 的 session，避免并发串台；agents / llmCaller 只构造一次（无 session 依赖）。
 */
export function createMastraRunner(options: CreateMastraRunnerOptions = {}): { runner: ChatRunner; resumer: ChatResumer } {
  const buildAgents = options.buildAgents ?? defaultBuildAgents;
  const buildLlmCaller = options.buildLlmCaller ?? defaultBuildLlmCaller;
  const buildMastra = options.buildMastra ?? defaultBuildMastra;
  const runRouterChatImpl = options.runRouterChat ?? defaultRunRouterChat;
  const resumeWorkflowImpl = options.resumeWorkflow ?? defaultResumeWorkflow;

  // agents 在装配时一次性构造（无 session 依赖）；resource agent 按需添加到 executors。
  let cachedAgents: AssembleAgents | undefined;
  let cachedExecutors: SubAgentExecutors | undefined;
  let cachedLlm: RouterLlmCaller | undefined;

  function ensureAgents(): { agents: AssembleAgents; executors: SubAgentExecutors; llm: RouterLlmCaller } {
    if (!cachedAgents) {
      // 只有 default buildAgents 才需要真 settings；测试注入自定义 buildAgents 时允许 settings 缺席。
      if (!options.buildAgents && !options.settings) {
        throw new Error("createMastraRunner: missing AiSettings (provider/model/apiKey)");
      }
      const settings = options.settings ?? ({} as AiSettings);
      cachedAgents = buildAgents(settings);
      // LCA06：注入了研究窗口工厂 → resource-retrieval 升级为授权研究 executor
      // （同一私有检索依赖；回答模型默认用研究 agent）。
      const research = options.createContentResearchSession
        ? {
            embeddingProvider: options.embeddingProvider,
            searchResources: createCallerSessionResourceDeps(options.embeddingProvider).searchResources,
            loadResource: async (id: string, session?: Surreal) => {
              if (!session) throw new Error("missing caller session");
              return (await createResourceSearchService({ session }).getResourceDetail({ resourceId: id })).resource;
            },
            answerModel: options.researchAnswerModel
              ?? buildRouterLlmCaller(createResearchAgent(settings), "research-answer"),
          }
        : undefined;
      cachedExecutors = buildExecutors(cachedAgents, {
        resource: options.resource ?? createCallerSessionResourceDeps(options.embeddingProvider, options.searchPlatformContent),
        research,
      });
      cachedLlm = buildLlmCaller(cachedAgents);
    }
    return { agents: cachedAgents, executors: cachedExecutors!, llm: cachedLlm! };
  }

  return {
    async runner(input) {
      const { executors, llm } = ensureAgents();
      const mastra = buildMastra(input.surrealSession, input.ownerSubject, input.assertWritable);
      return runRouterChatImpl({
        mastra,
        signal: input.signal,
        deadlineAt: input.deadlineAt,
        text: input.text,
        userContext: input.userContext,
        surrealSession: input.surrealSession,
        executors,
        llmCaller: llm,
        decisionModel: options.decisionModel,
        jevConfidenceThreshold: options.jevConfidenceThreshold,
        streamId: input.streamId,
        runId: input.runId,
        planOverride: input.planOverride,
        openContentSession: input.openContentSession,
        pushChunk: input.pushChunk,
        pushProgress: input.pushProgress,
        onSuspend: input.onSuspend,
        answerResourceSelection: buildAnswerResourceSelection(input.surrealSession),
      });
    },

    async resumer(input) {
      const { executors, llm } = ensureAgents();
      const mastra = buildMastra(input.surrealSession, input.ownerSubject, input.assertWritable);
      return resumeWorkflowImpl({
        mastra,
        runId: input.runId,
        deadlineAt: input.deadlineAt,
        decision: input.decision,
        openContentSession: input.openContentSession,
        surrealSession: input.surrealSession,
        executors,
        llmCaller: llm,
        answerResourceSelection: buildAnswerResourceSelection(input.surrealSession),
        userContext: input.userContext,
        streamId: input.streamId,
        pushChunk: input.pushChunk,
        pushProgress: input.pushProgress,
        onSuspend: input.onSuspend,
      });
    },
  };
}
