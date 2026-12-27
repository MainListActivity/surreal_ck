import type { InternalAiGate } from "../internal-ai/gate";
import { Hono } from "hono";
import { validator } from "hono/validator";
import type { MiddlewareHandler } from "hono";
import type { Surreal } from "surrealdb";
import { StringRecordId } from "surrealdb";
import type { AiContextSnapshot, ResumeDecision } from "@surreal-ck/shared";
import {
  AI_CHAT_ACTION_KEY,
  AiContextSnapshotSchema,
  ResumeAiWorkflowRequestSchema,
} from "@surreal-ck/shared";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import { AiAllowanceError } from "../ai-allowance/service";
import type { ContentResearchSessionFactory } from "../research/window";
import type { OpenContentResearchSession } from "../../ai/mastra/workflows/router-workflow";
import { claimResumeWindow } from "../research/resume-window";
import { ChatDeliveryStore, authorizeDelivery, requestDigest, type DeliveryPlatformVerifier } from "../ai/delivery-store";
import { callerRunDiagnostics, sessionForPhase } from "../ai/caller-session";
import { traceResearchDelivery } from "../ai/research-authority-log";
import { boundedAwait } from "../ai/run-diagnostics";
import { loadSuspendedRunDecision } from "../ai/suspend-recovery";
import {
  CHAT_WRITE_FENCE_ERRORS,
  claimSuspendDecision,
  consumeSuspendAndWrite,
  fenceRejected,
  isRunTerminal,
  loadRunFenceState,
  loadSuspendFence,
  releaseSuspendDecision,
} from "../ai/write-fence";
import { isWorkbookWriteArchived, isWriteOutcomeUnconfirmed, WORKBOOK_WRITE_ARCHIVED, WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { proposalWriteTargetFrom, writeProposalValues } from "../ai/proposal-write";
import {
  AiStructuredIntentSchema,
  type RecordWriteProposal,
  type RowPatchProposal,
} from "@surreal-ck/shared";
import type { AiDeliveryProof, ChatStreamEvent, SessionUser, WorkflowSuspendedEvent } from "@surreal-ck/shared";
import type { RunRecord, RunRegistry } from "../ai/run-registry";
import { createRolloutGateChecker, type RolloutGateChecker } from "../rollout/gate-check";
import { closeSurrealBounded } from "../db/surreal-close";
import { chatLatency, inChatLatency, type ChatLatency } from "../ai/chat-latency";

/** 用调用者 OIDC token 在 SurrealDB 上 authenticate 出一条会话（admin / participant access）。失败即抛。 */
export type CallerSessionFactory = (rawToken: string) => Promise<Surreal>;

/** 把 Mastra router workflow 的启动 / 续跑封装成可注入的服务，路由本体不直接依赖 Mastra 装配。 */
/** run 终态：success 交付可用结果；suspended 等决策；failed/cancelled 未交付。 */
export type RunTerminalOutcome = "success" | "suspended" | "cancelled" | "failed";

export type AiChatService = {
  /** 后台启动一个 router workflow run；应立即返回，workflow 在后台继续跑（事件经 RunBus 推送）。 */
  startChat(input: {
    runId: string;
    message: string;
    userContext?: AiContextSnapshot;
    surrealSession: Surreal;
    assertWritable?: () => Promise<void>;
    /** 调用者 OIDC subject；stream 授权和 Mastra 上下文识别用，DB 归因走 caller session 的 $auth。 */
    ownerSubject: string;
    /** composer 显式提交模式；resource-search 确定性进入资源检索子 agent。 */
    composerMode?: "chat" | "resource-search";
    /** LCA06：调用者 content_reader 窗口工厂（路由层用调用者 token 构造；模型不可自选上下文）。 */
    openContentSession?: OpenContentResearchSession;
    /** run 到达终态时回调一次（suspended 也回调——门禁据此决定释放还是保留预留）。 */
    onResult?: (event: Extract<ChatStreamEvent, { kind: "done" }>, proofs: AiDeliveryProof[]) => Promise<void>;
    onTerminal?: (outcome: RunTerminalOutcome) => void | Promise<void>;
  }): Promise<void>;
  /** 后台续跑一个已 suspend 的 run：用（可能已刷新的）新 session 提交 decision；workflow state 不持有 session。 */
  resumeChat(input: {
    runId: string;
    decision: ResumeDecision;
    surrealSession: Surreal;
    assertWritable?: () => Promise<void>;
    /** 调用者 OIDC subject；stream 授权和 Mastra 上下文识别用，DB 归因走 caller session 的 $auth。 */
    ownerSubject: string;
    openContentSession?: OpenContentResearchSession;
    onResult?: (event: Extract<ChatStreamEvent, { kind: "done" }>, proofs: AiDeliveryProof[]) => Promise<void>;
    onTerminal?: (outcome: RunTerminalOutcome) => void | Promise<void>;
  }): Promise<void>;
};

/** AI 额度门禁的窄接口：reserve 失败抛 AiAllowanceError；finishByRun 幂等收口。 */
export type AiAllowanceGate = {
  reserve(input: {
    db: string;
    actor: StringRecordId;
    channel: "interactive" | "employee" | "api_mcp" | "batch";
    actionKey: string;
    idempotencyKey: string;
    runId: string;
  }): Promise<{ metered: boolean }>;
  resume?(input: { db: string; actor: StringRecordId; runId: string; actionKey: string; idempotencyKey: string }): Promise<{ metered: boolean }>;
  finishByRun(input: { db: string; runId: string; outcome: "success" | "failure" | "cancelled" }): Promise<void>;
};

export type AiChatRoutesDeps = {
  internalAiGate?: InternalAiGate;
  service: AiChatService;
  createCallerSession: CallerSessionFactory;
  registry: RunRegistry;
  /** LCA05 共享 AI 额度门禁；未注入时 /api/chat 不计量（向后兼容）。 */
  allowance?: AiAllowanceGate;
  deliveries?: ChatDeliveryStore;
  /** LCA06：为调用者开设 content_reader 研究窗口的工厂；注入后 AI 研究可联合平台授权语料。 */
  createContentResearchSession?: ContentResearchSessionFactory;
  /**
   * LCA14/D1：已完成交付的平台证据复核器——只读当前事实与权益快照，不开 content_reader
   * 会话、不经 IdP 换票（生产 AC2：IdP 降级时窗口路径把 recover 拖到连接层 502）。
   */
  createDeliveryVerifier?: (user: SessionUser) => DeliveryPlatformVerifier;
  /** LCA14：legal_research_ai 灰度开关；默认真实实现（_system 每请求新读，无缓存）。 */
  rolloutGates?: RolloutGateChecker;
  assertWorkspaceWritable?: (database: string) => Promise<void>;
  requireUser?: () => MiddlewareHandler<AppBindings>;
};

async function closeCallerSessionQuietly(session: Surreal): Promise<void> {
  const close = (session as unknown as { close?: () => Promise<unknown> | unknown }).close;
  if (typeof close !== "function") return;
  await closeSurrealBounded({
    close: async () => {
      try {
        await close.call(session);
      } catch (error) {
        console.warn("[ai-chat] failed to close caller session after startup failure", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
}

const resumeDecisionJson = validator("json", (value: { decision?: unknown; suspendKey?: unknown }, c) => {
  const parsed = ResumeAiWorkflowRequestSchema.safeParse({
    runId: c.req.param("runId"),
    decision: value?.decision,
  });
  if (!parsed.success) {
    throw new HttpError(400, "chat-resume-invalid", "resume payload is invalid", parsed.error.flatten());
  }
  const suspendKey = typeof value?.suspendKey === "string" && value.suspendKey ? value.suspendKey : undefined;
  return {
    runId: parsed.data.runId,
    decision: parsed.data.decision as ResumeDecision,
    ...(suspendKey ? { suspendKey } : {}),
  };
});

export function createAiChatRoutes(deps: AiChatRoutesDeps) {
  const requireUser = deps.requireUser ?? requireOidc;
  const rolloutGates = deps.rolloutGates ?? createRolloutGateChecker();
  const requireStartUser = requireUser();
  const startTiming: MiddlewareHandler<AppBindings> = (c, next) => inChatLatency(() => requireStartUser(c, async () => {
    chatLatency()?.mark("oidcVerified");
    await next();
  }));

  /**
   * LCA14：法律研究 AI 灰度开关在每次新模型调用（新 run 与暂停续跑）前强制；
   * 关闭 → 403 拒绝；开关状态读失败 → 503 fail closed。token 无 db claim
   * 时无 workspace 归属可查——该请求会在后续 signin/计量阶段被拒，安全。
   */
  async function assertResearchAiEnabled(user: AppBindings["Variables"]["user"]): Promise<void> {
    const db = workspaceDb(user);
    if (!db) return;
    await deps.assertWorkspaceWritable?.(db);
    let state: "enabled" | "disabled";
    try {
      state = await rolloutGates(db, "legal_research_ai");
    } catch {
      throw new HttpError(503, "legal-research-ai-unavailable", "灰度开关状态暂不可读，请稍后重试");
    }
    if (state === "disabled") {
      throw new HttpError(403, "legal-research-ai-suspended", "法律研究 AI 已由平台运营暂停");
    }
  }

  /**
   * token 的 `db` scope claim = 目标 workspace database 名；缺失时返回 undefined。
   * 真实调用方无 db claim 就无法 signin 到 ws db（在门禁之前已 403），
   * 所以缺 claim 时跳过计量是安全的，不构成绕过。
   */
  function workspaceDb(user: AppBindings["Variables"]["user"]): string | undefined {
    const db = (user.raw as Record<string, unknown> | undefined)?.db;
    return typeof db === "string" && db.length > 0 ? db : undefined;
  }

  function assertChatWritable(user: AppBindings["Variables"]["user"]): Promise<void> | undefined {
    const db = workspaceDb(user);
    return db ? deps.assertWorkspaceWritable?.(db) : undefined;
  }

  async function setDeliveryStatus(
    session: Surreal, runId: string, user: AppBindings["Variables"]["user"], status: "suspended" | "failed",
  ): Promise<void> {
    if (!deps.deliveries) return;
    await assertChatWritable(user);
    await deps.deliveries.status(session, runId, status);
  }

  /** 调用者会话 → user record id（admin JWT 经 $token.sub 反查；participant/employee 即 $auth）。 */
  async function callerUserId(session: Surreal): Promise<StringRecordId> {
    let result: unknown;
    try {
      result = await session.query("RETURN fn::current_user()");
    } catch (error) {
      throw new HttpError(503, "chat-actor-unavailable", "cannot reach workspace database; retry later", {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    const statement = Array.isArray(result) ? result[0] : result;
    const value = Array.isArray(statement) ? statement[0] : statement;
    if (value == null) {
      throw new HttpError(403, "chat-actor-unresolved", "cannot resolve caller user record");
    }
    return new StringRecordId(String(value));
  }

  function allowanceFail(error: unknown): never {
    if (!(error instanceof AiAllowanceError)) throw error;
    const status = error.code === "ai-allowance-insufficient" ? 402
      : error.code === "ai-allowance-unavailable" ? 503
      : 403;
    throw new HttpError(status, error.code, error.message, error.details);
  }

  /** 计量过的 run：终态回调把预留结算/释放；suspended 不收口（预留跨 resume 保留到 deadline）。 */
  function meteredTerminalHandler(db: string, runId: string): (outcome: RunTerminalOutcome) => Promise<void> {
    return async (outcome) => {
      if (outcome === "suspended") return;
      await deps.allowance
        ?.finishByRun({
          db,
          runId,
          outcome: outcome === "success" ? "success" : outcome === "cancelled" ? "cancelled" : "failure",
        });
    };
  }

  /** token 通过了 OIDC 校验，但 SurrealDB access AUTHENTICATE 拒绝（db 不存在 / scope 不匹配）→ 403。 */
  async function signIn(rawToken: string): Promise<Surreal> {
    try {
      return await deps.createCallerSession(rawToken);
    } catch (error) {
      throw new HttpError(403, "chat-signin-failed", "Failed to sign in to workspace with caller token", {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 交付复核器：recover/WS 补取只读当前授权事实与快照（不经 IdP、不开研究窗口），
   * IdP 降级不再把同步请求拖到连接超时。未注入时不具备平台证据复核能力 → fail closed。
   */
  function platformVerifier(user: AppBindings["Variables"]["user"]): DeliveryPlatformVerifier | undefined {
    return deps.createDeliveryVerifier?.(user);
  }
  function registerRun(runId: string, user: AppBindings["Variables"]["user"], resume?: RunRecord["resume"], latency?: ChatLatency): { streamToken: string } {
    return deps.registry.register({ runId, ownerSubject: user.subject, ownerDatabase: workspaceDb(user), resume, ...(latency ? { latency } : {}), authorize: deps.deliveries ? () => traceResearchDelivery("stream_authorize", runId, async () => {
      const session = await signIn(user.rawToken);
      try {
        const row = await deps.deliveries!.read(session, runId);
        if (row.status === "complete") {
          const payload = deps.deliveries!.decrypt(row, workspaceDb(user)!, user.subject);
          await authorizeDelivery(session, payload.proofs, platformVerifier(user));
        } else {
          await authorizeDelivery(session, [], platformVerifier(user));
        }
      } finally { await closeCallerSessionQuietly(session); }
    }) : undefined });
  }

  function assertRunOwner(record: RunRecord, user: AppBindings["Variables"]["user"]): void {
    if (record.ownerSubject !== user.subject || (record.ownerDatabase !== undefined && record.ownerDatabase !== workspaceDb(user))) {
      throw new HttpError(403, "chat-run-forbidden", "Run is not owned by caller");
    }
  }

  async function reattachRun(
    session: Surreal,
    runId: string,
    user: AppBindings["Variables"]["user"],
    window?: { resumeFence?: string; suspendKey?: string },
  ) {
    await authorizeDelivery(session, [], platformVerifier(user));
    const local = deps.registry.get(runId);
    if (!local || (window?.resumeFence && local.resume?.fence !== window.resumeFence)
      || (window?.suspendKey && local.resume?.suspendKey !== window.suspendKey)) {
      // 发布桥接时本地 registry 与 RunBus 未命中，不代表共享交付已终止。
      throw new HttpError(503, "chat-stream-temporarily-unavailable", "当前节点暂不可续读这条回复，请稍后重试");
    }
    assertRunOwner(local, user);
    const { streamToken } = registerRun(runId, user, local.resume);
    return { runId, streamUrl: `/api/chat/stream?runId=${runId}`, streamToken };
  }

  function deliveryHooks(session: Surreal, runId: string, user: AppBindings["Variables"]["user"], meteredDb?: string, latency?: ChatLatency) {
    // PG-1：delivery 读写记 persist 阶段——run 取消后终态落库仍须可派发。
    const persist = sessionForPhase(session, "persist");
    return {
      onResult: deps.deliveries ? (event: Extract<ChatStreamEvent, { kind: "done" }>, proofs: AiDeliveryProof[]) =>
        traceResearchDelivery("delivery_commit", runId, async () => {
          await authorizeDelivery(session, proofs, platformVerifier(user));
          await assertChatWritable(user);
          await deps.deliveries!.save(persist, workspaceDb(user)!, user.subject, { event, proofs });
        }) : undefined,
      onTerminal: async (outcome: RunTerminalOutcome) => {
        // 终态链各环节尽力而为且失败可见：任何一步抛错不得跳过后续的
        // 账本落库 / 额度释放 / 诊断写（它们各有独立守卫，互不拖垮）。
        const warn = (step: string, error: unknown) => console.warn(`[ai-chat] onTerminal ${step} failed`, {
          runId,
          message: error instanceof Error ? error.message : String(error),
        });
        const row = deps.deliveries
          ? await deps.deliveries.find(persist, runId).catch((error) => { warn("find", error); return undefined; })
          : undefined;
        // Persistence survived a settlement/network failure: keep the successful result authoritative.
        const durableSuccess = row?.status === "complete";
        if (durableSuccess) {
          try { deps.deliveries!.decrypt(row!, workspaceDb(user)!, user.subject); } catch (error) { warn("decrypt", error); }
        }
        // status 的 WHERE 守卫（status INSIDE ["running","suspended"]）保证不会覆盖 complete 行。
        if (deps.deliveries && !durableSuccess) {
          await setDeliveryStatus(persist, runId, user, outcome === "suspended" ? "suspended" : "failed")
            .catch((error) => warn("status", error));
        }
        if (meteredDb) {
          await meteredTerminalHandler(meteredDb, runId)(durableSuccess ? "success" : outcome)
            .catch((error) => warn("metered", error));
        }
        // PG-1：终态操作诊断快照随 chat_delivery 行持久化。审计写自身有界，
        // 失败只记 warn——不得拖住终态，也不得覆盖上面的业务终态结果。
        const diag = callerRunDiagnostics(session);
        if (deps.deliveries && diag) {
          try {
            await assertChatWritable(user);
            await boundedAwait(
              deps.deliveries.recordRunDiagnostics(persist, runId, {
                ...diag.snapshot(outcome), ...(latency ? { latency: latency.snapshot() } : {}),
              }),
              {
                timeoutMs: diag.config.auditWriteTimeoutMs,
                timeoutError: () => new Error("run-diagnostics-persist-timeout"),
              },
            );
          } catch (error) {
            console.warn("[ai-chat] run diagnostics persist failed", {
              runId,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      },
    };
  }
  async function readCompletedDelivery(
    session: Surreal, runId: string, user: AppBindings["Variables"]["user"],
    row: Awaited<ReturnType<ChatDeliveryStore["read"]>>,
  ) {
    return traceResearchDelivery("delivery_recover", runId, async () => {
      const result = deps.deliveries!.decrypt(row, workspaceDb(user)!, user.subject);
      await authorizeDelivery(session, result.proofs, platformVerifier(user));
      return result.event;
    });
  }

  async function recoverRun(session: Surreal, runId: string, user: AppBindings["Variables"]["user"]):
    Promise<{ runId: string; streamUrl: string; streamToken: string; result?: Extract<ChatStreamEvent, { kind: "done" }>; suspended?: WorkflowSuspendedEvent }> {
    let row = await deps.deliveries!.read(session, runId);
    // 交付行可能落后于挂起快照或续跑窗口，即使当前进程仍缓存着旧段。
    // failed/cancelled 也要取快照：安全重跑的证明依赖终态快照（dot 复审 #798）。
    const decision = row.status !== "complete"
      ? await loadSuspendedRunDecision(session, runId)
      : undefined;
    // 只有持久化的执行失败才可归还预留。success 快照仍可能在保存最终回复。
    if (row.status === "running" && !deps.registry.get(runId)
      && ["failed", "cancelled", "canceled"].includes(decision?.status ?? "")) {
      await authorizeDelivery(session, [], platformVerifier(user));
      await setDeliveryStatus(session, runId, user, "failed");
      row = await deps.deliveries!.read(session, runId);
      const db = workspaceDb(user);
      if (row.status === "failed" && deps.allowance && db) {
        await deps.allowance.finishByRun({ db, runId, outcome: "failure" });
      }
    }
    if (row.status === "complete") {
      const result = await readCompletedDelivery(session, runId, user, row);
      // Idempotent reconciliation: never reserve or call the model for a completed delivery.
      const db = workspaceDb(user);
      if (deps.allowance && db) await deps.allowance.finishByRun({ db, runId, outcome: "success" });
      return { runId, streamUrl: `/api/chat/stream?runId=${runId}`, streamToken: "", result };
    }
    if (decision?.suspended) {
      let suspended = decision.suspended;
      const { suspendKey } = suspended;
      const fence = suspendKey ? await loadSuspendFence(session, runId, suspendKey) : undefined;
      if (fence?.status === "consumed") {
        if (suspended.kind !== "await-write-confirm") throw fenceRejected(CHAT_WRITE_FENCE_ERRORS.consumed);
        // 业务写已提交，但该决策仍可认领一次 write-confirmed 续跑。
        suspended = { ...suspended, writeCommitted: true };
      }
      if (fence?.status === "resumed" || (!fence && decision.resumeFence)) {
        return reattachRun(session, runId, user, { resumeFence: decision.resumeFence, suspendKey });
      }
      await authorizeDelivery(session, [], platformVerifier(user));
      return { runId, streamUrl: "", streamToken: "", suspended };
    }
    if (decision?.status === "running" || decision?.resumeFence || row.status === "running") {
      return reattachRun(session, runId, user, { resumeFence: decision?.resumeFence });
    }
    // 终态分支分两档（dot 复审 #798）：
    // - 可证明安全重跑：workflow_run 快照存在且为 failed/cancelled 终态，
    //   且全 run 无任何 consumed 写栅栏（无已提交业务写）——新轮不会并提同一业务动作；
    // - 其余一切（快照缺失/成功态/存在已消费栅栏/行仍 running 但无据可查）都是
    //   结果未知：只许核对原轮，绝不放行重生成。
    if (decision && ["failed", "cancelled", "canceled"].includes(decision.status)) {
      // 放行重生成需要两层证明（dot 复审 #798）：
      // 1) 覆盖证明：本 run 至少一行栅栏——栅栏时代每次 suspend（含非写决策）都由 workflow
      //    在 suspend 前建行，行存在即证明该轮受栅栏覆盖。栅栏部署前的旧轮没有任何行，
      //    「查不到记录」不等于没有写过，一律只准核对原轮；
      // 2) 无写证明：不存在 consumed_by="write-confirmed" 且 status IN (consumed, resumed)
      //    的持久凭据（必须含 resumed——写确认续跑后状态机会推进 consumed → resumed）。
      // 查询失败 ≠ 查无记录：读凭据出错时结果未知，只准核对原轮，绝不放行重生成。
      type FenceRow = { status?: unknown; consumed_by?: unknown };
      let fenceRows: FenceRow[] = [];
      let proofQueryFailed = false;
      try {
        fenceRows = await session.query<[FenceRow[]]>(
          `SELECT status, consumed_by FROM chat_write_fence WHERE run_id = $runId
            AND owner_user = fn::current_user();`,
          { runId },
        ).then((r) => r?.[0] ?? []);
      } catch {
        proofQueryFailed = true;
      }
      const covered = fenceRows.length > 0;
      const writeProof = fenceRows.some((row) =>
        row.consumed_by === "write-confirmed" && (row.status === "consumed" || row.status === "resumed"));
      if (covered && !writeProof && !proofQueryFailed) {
        throw new HttpError(409, "chat-run-rerun-safe", "该运行已终结且确认无在途业务写入，可安全重新生成");
      }
    }
    throw new HttpError(409, "chat-run-not-running", row.status === "suspended" ? "研究已暂停，请提交原决策继续" : "运行结果未知——请继续核对原运行，确认终结前不会重复扣费");
  }

  async function resumeRun(input: {
    runId: string;
    decision: ResumeDecision;
    user: AppBindings["Variables"]["user"];
    /** 调用方声明的 suspend 路径键；缺席时由持久态推导当前挂起的那次暂停。 */
    suspendKey?: string;
  }): Promise<{ runId: string; streamUrl: string; streamToken: string; result?: Extract<ChatStreamEvent, { kind: "done" }> }> {
    const { runId, decision, user } = input;
    const known = deps.registry.get(runId);
    if (known) assertRunOwner(known, user);
    // LCA14：续跑=新模型调用，同样受法律研究 AI 开关约束（先查再签会话）。
    await assertResearchAiEnabled(user);
    // 内存 registry 只负责 stream；运行归属和并发窗口由当前 workspace 的持久化记录决定。
    const session = await signIn(user.rawToken);
    const assertWritable = async () => { await assertChatWritable(user); };
    let release: (() => Promise<void>) | undefined;
    const releaseWindow = async () => {
      await release?.().catch((error: unknown) => {
        console.warn("[ai-chat] resume window release failed", {
          runId, message: error instanceof Error ? error.message : String(error),
        });
      });
    };
    let fenceClaim: { claimed: boolean; prevStatus?: string } | undefined;
    let suspendKeyForClaim: string | undefined;
    try {
      const runState = await loadRunFenceState(session, runId);
      const suspendKey = input.suspendKey ?? runState?.suspendKey;
      suspendKeyForClaim = suspendKey;
      const delivered = await deps.deliveries?.find(session, runId);
      if (delivered?.status === "complete") {
        const recovered = await recoverRun(session, runId, user);
        await closeCallerSessionQuietly(session);
        return recovered;
      }
      // PG-1 栅栏：resume 前先原子认领这次 suspend 的决策位（pending → resumed，
      // 或写已落库的 consumed → resumed 仅限 write-confirmed）。已 resumed / 已消费 /
      // run 终态一律具名 409，不静默成功、不推进任何状态；恢复卡 / 第二标签页的重复
      // 决策在这里被挡掉。delivered-complete 的恢复路径先行返回，不参与认领。
      if (suspendKey) {
        fenceClaim = await claimSuspendDecision(session, {
          runId,
          suspendKey,
          decision: decision.kind,
          runStatus: runState?.status,
        });
      }
      const resumeFence = crypto.randomUUID();
      release = await claimResumeWindow(session, runId, { fence: resumeFence, assertWritable });
      const resumeDb = workspaceDb(user);
      if (deps.allowance?.resume && resumeDb) {
        try {
          await deps.allowance.resume({ db: resumeDb, actor: await callerUserId(session),
            runId, actionKey: AI_CHAT_ACTION_KEY, idempotencyKey: `${runId}:resume:${JSON.stringify(decision)}` });
        } catch (error) { allowanceFail(error); }
      }
      const hooks = delivered ? deliveryHooks(session, runId, user, resumeDb) : undefined;
      const finish = hooks?.onTerminal ?? (deps.allowance && resumeDb ? meteredTerminalHandler(resumeDb, runId) : undefined);
      const onTerminal = async (outcome: RunTerminalOutcome) => {
        try {
          await finish?.(outcome);
        } finally {
          await releaseWindow();
        }
      };
      const internalScope = deps.internalAiGate && resumeDb
        ? await deps.internalAiGate.bind(user.subject, resumeDb, runId) : undefined;
      await (deps.internalAiGate?.inRun.bind(deps.internalAiGate) ?? ((_scope, work) => work()))(internalScope, () => deps.service.resumeChat({ runId, decision, surrealSession: session, ownerSubject: user.subject,
        assertWritable,
        openContentSession: deps.createContentResearchSession ? () => deps.createContentResearchSession!(user) : undefined,
        onResult: hooks?.onResult, onTerminal }));
      const { streamToken } = registerRun(runId, user, { fence: resumeFence, suspendKey });
      return { runId, streamUrl: `/api/chat/stream?runId=${runId}`, streamToken };
    } catch (error) {
      // resume 投递失败：认领过的决策位回滚到原状态（pending/consumed），卡片可重试；
      // 不回滚会让一次瞬时失败把这次 suspend 永久锁死在 resumed。
      if (fenceClaim?.claimed && suspendKeyForClaim) {
        await releaseSuspendDecision(session, {
          runId,
          suspendKey: suspendKeyForClaim,
          decision: decision.kind,
          prevStatus: fenceClaim.prevStatus,
        }).catch(() => undefined);
      }
      await releaseWindow();
      await closeCallerSessionQuietly(session);
      throw error;
    }

  }

  /**
   * PG-1 写栅栏端点：提案确认写在**调用者身份**的同一事务内完成
   * 「消费该 suspend + 落业务数据」，首次确认原子消费，后续任何实例
   * （恢复卡 / 第二标签页 / 回放流）具名幂等拒绝，零写入、零状态推进。
   *
   * 拒绝在事务内以「UPDATE 未命中」判定后回滚，不依赖任何客户端内存标志；
   * 写失败同样回滚，消费随之撤销，卡片可重试。
   */
  async function confirmProposalWrite(input: {
    runId: string;
    suspendKey: string;
    intent: unknown;
    values: Record<string, unknown>;
    user: AppBindings["Variables"]["user"];
  }): Promise<{ written: Record<string, unknown>; created: boolean }> {
    const parsed = AiStructuredIntentSchema.safeParse(input.intent);
    if (!parsed.success || (parsed.data.type !== "row-patch-proposal" && parsed.data.type !== "record-write-proposal")) {
      throw new HttpError(422, "chat-write-invalid-intent", "提案内容无法识别，请重新发起 AI 分析。");
    }
    const runState = await (async () => {
      const session = await signIn(input.user.rawToken);
      try {
        return await loadRunFenceState(session, input.runId);
      } finally {
        await closeCallerSessionQuietly(session);
      }
    })();
    if (!runState) throw new HttpError(403, "chat-run-forbidden", "当前身份不能确认该次运行");
    if (isRunTerminal(runState.status)) throw fenceRejected(CHAT_WRITE_FENCE_ERRORS.runEnded);
    // 只允许确认「当前挂着的那次 suspend」：键对不上说明该 suspend 已被后续决策推进
    // （或客户端拿的是陈旧/伪造键），一律具名拒绝，不落在任何残留 pending 行上。
    if (runState.suspendKey && runState.suspendKey !== input.suspendKey) {
      throw fenceRejected(CHAT_WRITE_FENCE_ERRORS.notPending);
    }

    const session = await signIn(input.user.rawToken);
    try {
      return await consumeSuspendAndWrite(session, {
        runId: input.runId,
        suspendKey: input.suspendKey,
        decision: "write-confirmed",
        runStatus: runState.status,
        work: (tx) => writeProposalValues(tx, {
          target: proposalWriteTargetFrom(parsed.data as RowPatchProposal | RecordWriteProposal),
          values: input.values,
        }),
      });
    } catch (cause) {
      if (isWorkbookWriteArchived(cause)) throw new HttpError(409, WORKBOOK_WRITE_ARCHIVED, "未保存：此工作簿已移入回收站。");
      if (isWriteOutcomeUnconfirmed(cause)) throw new HttpError(503, WORKBOOK_WRITE_UNCONFIRMED, "提案写入结果待核对，请勿重复提交。");
      throw cause;
    } finally {
      await closeCallerSessionQuietly(session);
    }
  }

  const proposalWriteJson = validator("json", (value: unknown) => {
    const body = value as { suspendKey?: unknown; intent?: unknown; values?: unknown } | null;
    const suspendKey = typeof body?.suspendKey === "string" ? body.suspendKey : "";
    const values = body?.values && typeof body.values === "object" && !Array.isArray(body.values)
      ? body.values as Record<string, unknown>
      : undefined;
    if (!suspendKey || !values) {
      throw new HttpError(400, "chat-write-invalid", "suspendKey 与 values are required");
    }
    return { suspendKey, intent: body?.intent, values };
  });

  return new Hono<AppBindings>()
    // 建连慢时只查原轮已持久交付的终态，不执行 recover 的重绑定、结算或写入。
    .get("/api/chat/runs/:runId/result", requireUser(), async (c) => {
      c.header("Cache-Control", "private, no-store");
      const runId = c.req.param("runId");
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(runId)) {
        throw new HttpError(400, "chat-run-id-invalid", "无效的对话轮次");
      }
      if (!deps.deliveries) return c.body(null, 204);
      const user = c.var.user;
      const session = await signIn(user.rawToken);
      try {
        const row = await deps.deliveries.read(session, runId);
        // “complete” 先于原轮正常收尾入库；等同轮成功终态的诊断回执，不提前触发前端的额度刷新。
        if (row.status !== "complete" || row.run_diagnostic?.runId !== runId || row.run_diagnostic?.reason !== "success") {
          return c.body(null, 204);
        }
        return c.json(await readCompletedDelivery(session, runId, user, row));
      } finally { await closeCallerSessionQuietly(session); }
    })
    .post("/api/chat/runs/:runId/recover", requireUser(), async (c) => {
      if (!deps.deliveries) throw new HttpError(503, "chat-recovery-unavailable", "研究恢复尚未配置");
      const session = await signIn(c.var.user.rawToken);
      try { return c.json(await recoverRun(session, c.req.param("runId"), c.var.user)); }
      finally { await closeCallerSessionQuietly(session); }
    })
    .post("/api/chat/runs/:runId/proposal-write", requireUser(), proposalWriteJson, async (c) => {
      const db = workspaceDb(c.var.user);
      if (db) await deps.assertWorkspaceWritable?.(db);
      const parsed = c.req.valid("json");
      const result = await confirmProposalWrite({
        runId: c.req.param("runId"),
        suspendKey: parsed.suspendKey,
        intent: parsed.intent,
        values: parsed.values,
        user: c.var.user,
      });
      return c.json(result);
    })
    .post("/api/chat/runs/:runId/resume", requireUser(), resumeDecisionJson, async (c) => {
      const parsed = c.req.valid("json");
      const result = await resumeRun({
        runId: parsed.runId,
        decision: parsed.decision,
        ...(parsed.suspendKey ? { suspendKey: parsed.suspendKey } : {}),
        user: c.var.user,
      });
      return c.json(result);
    })
    .post("/api/chat", startTiming, async (c) => {
      const latency = chatLatency();
      const body = await c.req.json().catch(() => null);
      const user = c.var.user;

      // ── resume 路径 ──
      if (body?.resume !== undefined && body?.resume !== null) {
        const parsed = ResumeAiWorkflowRequestSchema.safeParse(body.resume);
        if (!parsed.success) {
          throw new HttpError(400, "chat-resume-invalid", "resume payload is invalid", parsed.error.flatten());
        }
        const { runId, decision } = parsed.data;
        const legacySuspendKey = typeof body?.resume?.suspendKey === "string" ? body.resume.suspendKey : undefined;
        return c.json(await resumeRun({
          runId,
          decision: decision as ResumeDecision,
          ...(legacySuspendKey ? { suspendKey: legacySuspendKey } : {}),
          user,
        }));
      }

      // ── 新 run 路径 ──
      const message = typeof body?.message === "string" ? body.message : undefined;
      if (!message) {
        throw new HttpError(400, "chat-message-required", "message is required");
      }
      // contextSnapshot 可省略（service 会注入合法默认快照）；一旦提供就必须满足 schema，
      // 在 signIn 之前 fail-fast——不能先 200 受理再让 workflow 内部炸出不透明错误。
      let userContext: AiContextSnapshot | undefined;
      if (body?.contextSnapshot !== undefined && body?.contextSnapshot !== null) {
        const parsed = AiContextSnapshotSchema.safeParse(body.contextSnapshot);
        if (!parsed.success) {
          throw new HttpError(400, "chat-context-invalid", "contextSnapshot is invalid", parsed.error.flatten());
        }
        userContext = parsed.data as AiContextSnapshot;
      }
      const composerMode = body?.composerMode === "resource-search" || body?.composerMode === "chat"
        ? (body.composerMode as "chat" | "resource-search")
        : undefined;

      latency?.mark("requestParsed");
      // LCA14：启动 workflow（调用模型）前强制法律研究 AI 开关。
      await assertResearchAiEnabled(user);
      latency?.mark("workspaceVerified");

      const session = await signIn(user.rawToken);
      latency?.mark("callerVerified");

      let runId: string = crypto.randomUUID();
      // 客户端可带幂等键：同一次提交的网络重试不会重复预留/扣款。
      const idempotencyKey = typeof body?.idempotencyKey === "string" && body.idempotencyKey.length > 0
        ? body.idempotencyKey
        : runId;

      if (deps.deliveries) {
        if (!workspaceDb(user)) { await closeCallerSessionQuietly(session); throw new HttpError(403, "chat-workspace-required", "研究必须绑定当前工作区"); }
        try {
          // UI locale affects new model prose only. Old rows may include it in their request hash.
          const hash = (context: AiContextSnapshot | undefined) => requestDigest(JSON.stringify([message, context ?? null, composerMode ?? null]));
          const claim = await deps.deliveries.claim(session, {
            runId, requestKey: idempotencyKey,
            requestHash: hash(userContext && { ...userContext, uiLocale: undefined }),
            legacyRequestHashes: userContext && (["zh", "en"] as const).map(uiLocale =>
              hash(AiContextSnapshotSchema.parse({ ...userContext, uiLocale }))),
          });
          runId = claim.row.run_id;
          if (!claim.fresh) {
            try { return c.json(await recoverRun(session, runId, user)); }
            finally { await closeCallerSessionQuietly(session); }
          }
          // Register before the first awaited reserve, so concurrent retries never start another runner.
          registerRun(runId, user, undefined, latency);
        } catch (error) { await closeCallerSessionQuietly(session); throw error; }
      }

      latency?.mark("deliveryClaimed");
      // 计量门禁：在启动 workflow（调用模型）之前原子预留披露上限。
      let meteredDb: string | undefined;
      const gateDb = workspaceDb(user);
      if (deps.allowance && gateDb) {
        try {
          const actor = await callerUserId(session);
          const begun = await deps.allowance.reserve({
            db: gateDb,
            actor,
            channel: "interactive",
            actionKey: AI_CHAT_ACTION_KEY,
            idempotencyKey: deps.deliveries ? `chat:${requestDigest(JSON.stringify([user.subject, idempotencyKey]))}` : idempotencyKey,
            runId,
          });
          if (begun.metered) meteredDb = gateDb;
        } catch (error) {
          await setDeliveryStatus(session, runId, user, "failed").catch((cause) =>
            console.warn("[ai-chat] reservation failure status could not be saved", { runId, cause }));
          await closeCallerSessionQuietly(session);
          return allowanceFail(error);
        }
      }

      latency?.mark("allowanceReserved");
      const { streamToken } = registerRun(runId, user, undefined, latency);

      try {
        const internalScope = deps.internalAiGate && gateDb
          ? await deps.internalAiGate.bind(user.subject, gateDb, runId, idempotencyKey) : undefined;
        latency?.mark("budgetBound");
        await (deps.internalAiGate?.inRun.bind(deps.internalAiGate) ?? ((_scope, work) => work()))(internalScope, () => deps.service.startChat({
          runId,
          message,
          userContext,
          surrealSession: session,
          ownerSubject: user.subject,
          composerMode,
          assertWritable: async () => { await assertChatWritable(user); },
          // 惰性工厂：executor 在执行窗口内才打开 content_reader 会话；闭包持有调用者 token，
          // 不进入 workflow state / 消息 / 日志。
          openContentSession: deps.createContentResearchSession
            ? () => deps.createContentResearchSession!(user)
            : undefined,
          ...(deps.deliveries ? deliveryHooks(session, runId, user, meteredDb, latency) : { onTerminal: meteredDb ? meteredTerminalHandler(meteredDb, runId) : undefined }),
        }));
      } catch (error) {
        await setDeliveryStatus(session, runId, user, "failed").catch((cause) =>
          console.warn("[ai-chat] startup failure status could not be saved", { runId, cause }));
        if (meteredDb) {
          await deps.allowance
            ?.finishByRun({ db: meteredDb, runId, outcome: "failure" })
            .catch(() => undefined);
        }
        await closeCallerSessionQuietly(session);
        throw error;
      }

      const elapsed = latency?.mark("originResponse");
      if (elapsed !== undefined) c.header("Server-Timing", `ai_origin;dur=${elapsed.toFixed(1)}`, { append: true });
      return c.json({ runId, streamUrl: `/api/chat/stream?runId=${runId}`, streamToken });
    });
}
