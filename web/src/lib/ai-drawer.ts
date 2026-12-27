import { isWorkbookWriteArchived, isWriteOutcomeUnconfirmed, WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { waitUntilVisible } from "./idle-refresh";
import { pendingRun, pendingRunKey } from "./ai-pending";
import { apiNotice, notifyQuota } from "./quota/rejection";
import { aiZh } from "./i18n/ai.zh";
import { createDefaultAiContextSnapshot, chatWriteFenceMessage } from "@surreal-ck/shared";
import type {
  AiChatMessage,
  AiContextSnapshot,
  AiProgressEvent,
  AiToolCallRecord,
  ChatStreamEvent,
  ChatStreamFrame,
  DashboardDraftIntent,
  ResumeDecision,
  RecordWriteProposal,
  RowPatchProposal,
  WorkflowSuspendedEvent,
} from "@surreal-ck/shared";
import type { RowPatchWriteResult } from "./row-patch-card";

export type AiDrawerContextSnapshot = AiContextSnapshot & {
  workspaceSlug?: string;
};

export type ChatRunStart = {
  runId: string;
  streamUrl: string;
  streamToken: string;
  result?: Extract<ChatStreamEvent, { kind: "done" }>;
  /**
   * recover 命中仍处于 suspended 的 run 时返回等待中的决策载荷（从 workflow_run
   * 持久态还原）：前端据此重渲染确认卡/候选卡，无需先连 stream。
   */
  suspended?: WorkflowSuspendedEvent;
};

export type AiComposerMode = "chat" | "resource-search";

export type AiDrawerChatClient = {
  startChat(input: {
    message: string;
    contextSnapshot?: AiDrawerContextSnapshot;
    /** composer 显式提交模式；resource-search 确定性进入资源检索子 agent（RR-011/RR-014）。 */
    composerMode?: AiComposerMode;
    /** 提交级幂等键：重试复用同一键，服务端预留不重复扣款（LCA05）。 */
    idempotencyKey?: string;
  }): Promise<ChatRunStart>;
  recoverChat?(runId: string, signal?: AbortSignal): Promise<ChatRunStart>;
  peekCompletedChat?(runId: string, signal: AbortSignal): Promise<Extract<ChatStreamEvent, { kind: "done" }> | undefined>;
  /** `suspendKey` 为本次暂停的键；缺席时服务端按持久态推导当前挂起的那次。 */
  resumeChat(runId: string, decision: ResumeDecision, suspendKey?: string, signal?: AbortSignal): Promise<ChatRunStart>;
  /**
   * PG-1 受栅栏写端点：确认写与「消费该 suspend」在服务端同一事务内原子完成。
   * 缺席 = 服务端未开启栅栏，调用方必须回落到旧的浏览器直写路径。
   */
  writeProposal?(input: {
    runId: string;
    suspendKey: string;
    intent: RowPatchProposal | RecordWriteProposal;
    values: Record<string, unknown>;
  }): Promise<{ written: Record<string, unknown>; created: boolean }>;
};

export type AiDrawerStreamInput = {
  url: string;
  streamToken: string;
  afterSequence: number;
  afterSegment?: string;
  onEvent: (event: ChatStreamFrame) => void;
  onOpen?: () => void;
  onClose?: (code: number) => void;
  onIdleTimeout?: () => void;
};

export type AiDrawerStreamHandle = {
  close(): void;
  closed?: boolean;
};

export type ActiveAiRun = {
  runId: string;
  messageId: string;
};

type ResearchPause = Pick<Extract<WorkflowSuspendedEvent, { kind: "authorization_changed" }>, "query" | "restart" | "retryCause">;

export function researchPauseNotice(pause?: ResearchPause): "researchEnded" | "corpusTimedOut" | "authorizationChanged" {
  if (pause?.restart) return "researchEnded";
  return pause?.retryCause === "platform_query_timeout" ? "corpusTimedOut" : "authorizationChanged";
}

export type PendingAiIntent = {
  messageId: string;
  runId: string;
  /**
   * 本次 suspend 的稳定键（`<stepId>#<seq>`，服务端权威）。
   *
   * 去重粒度从 runId 降到「本次暂停」：同一 run 里的第二次暂停（不同 plan item，或同一
   * item 因授权变化再次提问）必须各自成卡，否则会被 runId 级去重整条吞掉。
   * 缺席（旧事件 / 老恢复态）时按 `runId|kind` 退化，保证历史数据仍只渲染一张卡。
   */
  suspendKey?: string;
  kind: "authorization_changed" | "ambiguous-candidates" | "resource-candidates" | "await-write-confirm" | "manual-research";
  authorizationChange?: ResearchPause;
  candidates?: Array<{
    id: string;
    label: string;
    summary?: string;
    score?: number;
    resourceType?: string;
    sourceUrl?: string;
  }>;
  /** 仅 kind === "await-write-confirm" 且 intent 是行分析提案时携带，驱动提案卡渲染。 */
  proposal?: RowPatchProposal | RecordWriteProposal;
  /** 服务端已确认写入已提交，等待继续回复。 */
  writeCommitted?: true;
  /** This attempt must be checked before any new decision. No persisted content is added. */
  writeUnconfirmed?: true;
  /** 仅 kind === "await-write-confirm" 且 intent 是仪表盘草稿时携带，驱动草稿卡渲染（D3-05）。 */
  dashboardDraft?: DashboardDraftIntent;
  /** 仅 kind === "manual-research" 携带：人工检索 panel 的会话上下文（RR-012）。 */
  research?: {
    sessionId: string;
    query: string;
    resourceType: string;
  };
  dismissed: boolean;
};

export type AiDrawerState = {
  messages: AiChatMessage[];
  pendingIntents: PendingAiIntent[];
  toolCallsByMessageId: Record<string, AiToolCallRecord[]>;
  sending: boolean;
  sendError: string | null;
  progressHint: AiProgressEvent | { kind: "routing" } | null;
  activeRun: ActiveAiRun | null;
  workspaceSlug: string | null;
  /** 最近一次可安全重发的读取请求所对应的用户消息。 */
  retryableMessageId: string | null;
  streamStatus: "reconnecting" | "retryable" | null;
  /**
   * 重新生成入口（用户消息 id）。只在原轮结果确定终结时出现（dot 复核 #798）：
   * 断网/503 只说明结果没取到——旧轮可能已成功，此时只许续读核对，不显示重生成。
   */
  regenerateMessageId: string | null;
};

export type AiDrawerSessionOptions = {
  chatClient: AiDrawerChatClient;
  connectStream: (input: AiDrawerStreamInput) => AiDrawerStreamHandle;
  /** Only run pointers, never tokens, answers or prompts. Server rechecks identity on recovery. */
  pendingStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  createId?: () => string;
  now?: () => string;
  scheduleTimeout?: (callback: () => void, delayMs: number) => () => void;
  onChange?: (state: AiDrawerState) => void;
};

export type AiDrawerSession = {
  snapshot(): AiDrawerState;
  canSendMessage(): boolean;
  appendLocalExchange(userContent: string, assistantContent: string): void;
  sendMessage(
    message: string,
    contextSnapshot: AiDrawerContextSnapshot,
    options?: { composerMode?: AiComposerMode },
  ): Promise<void>;
  continueResearch(messageId: string, action: "research-retry" | "research-continue-current", suspendKey?: string): Promise<void>;
  chooseCandidate(messageId: string, candidateId: string, suspendKey?: string): Promise<void>;
  dismissPendingIntent(messageId: string, suspendKey?: string): void;
  resumeWrite(messageId: string, decision: "write-confirmed" | "write-rejected", suspendKey?: string): Promise<void>;
  /**
   * PG-1 受栅栏确认写：服务端在同一事务内「消费该 suspend + 落业务数据」。
   * 写成功后由卡片继续走 `resumeWrite`；被拒时返回具名文案，卡片进 error 态可重试。
   */
  confirmProposalWrite(input: { messageId: string; suspendKey: string; values: Record<string, unknown> }): Promise<RowPatchWriteResult>;
  /** 人工检索完成：用已保存的资源 id resume workflow。成功才 dismiss 检索卡，失败上抛可重试。 */
  finishResearch(messageId: string, resourceIds: string[], suspendKey?: string): Promise<void>;
  /** 在原用户消息下重发同一读取请求，不复制用户消息。 */
  retryMessage(messageId: string): Promise<void>;
  retryStream(): Promise<void>;
  /** 原轮确定终结后的一键重新生成：新幂等键重发为新消息，半截回答保留不覆盖。 */
  regenerateMessage(messageId: string): Promise<void>;
  syncWorkspace(workspaceSlug: string | null | undefined): void;
  dispose(): void;
};

const ROUTING_HINT = { kind: "routing" } as const;
const STREAM_TIMEOUT_MESSAGE = aiZh.runtimeMessage.timeout;
const STREAM_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
const STREAM_RECOVERY_TIMEOUT_MS = 10_000;
const CHAT_FIRST_CONNECT_PEEK_MS = 8_000;
const CHAT_FIRST_CONNECT_PEEK_TIMEOUT_MS = 3_000;
const AI_USER_MESSAGES = new Set<string>([...Object.values(aiZh.runtimeMessage), aiZh.sendProblem]);

// 服务端明确证明 run 终结且无在途业务写，重生成不会与旧轮并发扣额度/并提业务动作。
// chat-run-not-running 不在其中：那是结果未知的歧义 409（旧轮可能仍挂起/写已提交），只许核对原轮。
const TERMINAL_DEAD_RUN_CODES = new Set(["chat-run-interrupted", "chat-run-ended", "chat-run-rerun-safe"]);

type RetryableRequest = {
  message: string;
  contextSnapshot: AiDrawerContextSnapshot;
  workspaceSlug: string | null;
  composerMode?: AiComposerMode;
  assistantMessageId: string;
  runId?: string;
  continuation?: StreamContinuation;
  /** 提交级幂等键：发送与重试共用，服务端据此复用同一预留。 */
  idempotencyKey: string;
};

type PendingRunCompletion = {
  runId: string;
  pendingIntent: PendingAiIntent;
  waitForReply: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
};

type StreamContinuation = ActiveAiRun & {
  allowRequestRetry: boolean;
  lastSequence: number;
  segmentId?: string;
  displayedChunks: number;
  resumedIntent?: PendingAiIntent;
};

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function httpStatus(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
    ? error.status
    : undefined;
}

function needsResumeRecovery(error: unknown): boolean {
  const status = httpStatus(error);
  return status === undefined || status >= 500 || status === 408 || status === 429
    || errorCode(error) === "chat-write-fence-consumed" || errorCode(error) === "chat-resume-window-busy";
}

function aiErrorMessage(error: unknown): string {
  const code = errorCode(error)?.toLowerCase() ?? "";
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
      ? error.message
      : String(error);
  const searchable = `${code} ${rawMessage}`.toLowerCase();

  if (AI_USER_MESSAGES.has(rawMessage)) return rawMessage;
  if (
    code === "ai-not-configured"
    || /missing[\s_-]*(?:ai[\s_-]*settings|[a-z_]*api[\s_-]*key)|ai service[^\n]*not configured|resumer not configured/u.test(searchable)
  ) {
    return aiZh.runtimeMessage.notConfigured;
  }
  if (code === "ai-allowance-insufficient") return aiZh.runtimeMessage.insufficient;
  if (code === "ai-action-unmetered" || code === "ai-action-not-entitled") {
    return aiZh.runtimeMessage.notEntitled;
  }
  if (code === "ai-allowance-unavailable") return aiZh.runtimeMessage.ledgerUnavailable;
  if (code === "authorization_changed") return aiZh.runtimeMessage.authorizationChanged;
  // PG-1 写栅栏：已消费 / run 已终态。服务端具名拒绝，前端给固定文案，绝不静默成功。
  const fenceMessage = chatWriteFenceMessage(code);
  if (fenceMessage) return fenceMessage;
  if (code === "chat-run-interrupted") return aiZh.runtimeMessage.runInterrupted;
  if (code === "chat-run-not-running") return aiZh.runtimeMessage.runNotRunning;
  if (code === "chat-run-ended") return aiZh.runtimeMessage.runEnded;
  if (code === "chat-run-rerun-safe") return aiZh.runtimeMessage.rerunSafe;
  if (code === "stream-timeout") return STREAM_TIMEOUT_MESSAGE;
  if (/forbidden|unauthori[sz]ed|permission|signin-failed|access denied/u.test(searchable)) {
    return aiZh.runtimeMessage.forbidden;
  }
  if (/validation|invalid|bad-request|zoderror|unprocessable/u.test(searchable)) {
    return aiZh.runtimeMessage.invalid;
  }
  // 生成中断契约优先于网络关键词；兼容旧服务端的 deadline / abort 消息。
  if (/生成流中断|ai-stream-interrupted|chat-run-deadline|aborterror|operation (?:was|is) aborted/u.test(searchable)) {
    return aiZh.runtimeMessage.generationInterrupted;
  }
  if (/network|fetch failed|connection|stream-interrupted/u.test(searchable)) {
    return aiZh.runtimeMessage.network;
  }
  return aiZh.sendProblem;
}

export function createAiDrawerSession(options: AiDrawerSessionOptions): AiDrawerSession {
  const createId = options.createId ?? (() => crypto.randomUUID());
  const now = options.now ?? (() => new Date().toISOString());
  const scheduleTimeout = options.scheduleTimeout ?? ((callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  });
  let activeStream: AiDrawerStreamHandle | null = null;
  let retryableStream: StreamContinuation | null = null;
  let pendingRunCompletion: PendingRunCompletion | null = null;
  const retryableRequests = new Map<string, RetryableRequest>();
  let workspaceGeneration = 0;
  let disposed = false;

  const state: AiDrawerState = {
    messages: [],
    pendingIntents: [],
    toolCallsByMessageId: {},
    sending: false,
    sendError: null,
    progressHint: null,
    activeRun: null,
    workspaceSlug: null,
    retryableMessageId: null,
    streamStatus: null,
    regenerateMessageId: null,
  };

  function cloneState(): AiDrawerState {
    return {
      ...state,
      messages: state.messages.map((message) => ({ ...message })),
      pendingIntents: state.pendingIntents.map((intent) => ({ ...intent })),
      toolCallsByMessageId: Object.fromEntries(
        Object.entries(state.toolCallsByMessageId).map(([key, value]) => [key, value.map((toolCall) => ({ ...toolCall }))]),
      ),
      activeRun: state.activeRun ? { ...state.activeRun } : null,
    };
  }

  function emitChange(): void {
    options.onChange?.(cloneState());
  }

  function replaceMessage(id: string, next: AiChatMessage): void {
    state.messages = state.messages.map((message) => (message.id === id ? next : message));
  }

  function patchMessage(id: string, patch: Partial<AiChatMessage>): void {
    state.messages = state.messages.map((message) => (message.id === id ? { ...message, ...patch } : message));
  }

  function clearRun(runId: string): void {
    if (state.activeRun?.runId === runId) {
      state.activeRun = null;
    }
  }

  function releaseRun(runId: string): void {
    clearRun(runId);
    const storage = options.pendingStorage;
    if (!state.workspaceSlug || !storage) return;
    const key = pendingRunKey(state.workspaceSlug);
    try {
      if (storage.getItem(key) === runId) storage.removeItem(key);
    } catch { /* Storage may be disabled. */ }
  }

  function dismissRun(runId: string): void {
    state.pendingIntents = state.pendingIntents.map((intent) =>
      intent.runId === runId && !intent.dismissed ? { ...intent, dismissed: true } : intent,
    );
    releaseRun(runId);
  }

  function canSendMessage(): boolean {
    return !disposed && !state.sending && activeStream === null;
  }

  function isCurrentWorkspace(generation: number): boolean {
    return !disposed && generation === workspaceGeneration;
  }

  function userMessageIdForAssistant(assistantMessageId: string): string | null {
    for (const [userMessageId, request] of retryableRequests) {
      if (request.assistantMessageId === assistantMessageId) return userMessageId;
    }
    return null;
  }

  /**
   * 一张卡的唯一身份：`suspendKey`（本次暂停），缺席时退回 `runId|kind`（老事件）。
   *
   * 所有「按消息找卡」的入口都必须用这个键：同一 run 的第二次 suspend 与第一次共享
   * messageId 与 runId，只按 messageId / runId 找会让第二张卡误操作第一张。
   */
  function intentKey(intent: Pick<PendingAiIntent, "runId" | "kind" | "suspendKey">): string {
    return intent.suspendKey ?? `${intent.runId}|${intent.kind}`;
  }

  function findIntent(messageId: string, suspendKey: string | undefined, kind: PendingAiIntent["kind"]): PendingAiIntent | undefined {
    return state.pendingIntents.find((intent) =>
      intent.messageId === messageId && !intent.dismissed && intent.kind === kind
      && intentKey(intent) === (suspendKey ?? `${intent.runId}|${kind}`));
  }

  function markPendingDismissed(messageId: string): void {
    state.pendingIntents = state.pendingIntents.map((intent) =>
      intent.messageId === messageId ? { ...intent, dismissed: true } : intent,
    );
  }

  function markIntentDismissed(target: PendingAiIntent): void {
    state.pendingIntents = state.pendingIntents.map((intent) =>
      intent === target ? { ...intent, dismissed: true } : intent,
    );
  }

  function settleRunCompletion(runId: string, error?: Error): void {
    if (pendingRunCompletion?.runId !== runId) return;
    const completion = pendingRunCompletion;
    pendingRunCompletion = null;
    if (error) {
      completion.reject(error);
      return;
    }
    markIntentDismissed(completion.pendingIntent);
    completion.resolve();
  }

  function closeActiveStream(): void {
    const stream = activeStream;
    activeStream = null;
    state.streamStatus = null;
    stream?.close();
  }

  function rememberRun(runId: string, messageId: string, allowRequestRetry = false): StreamContinuation {
    const continuation = { runId, messageId, allowRequestRetry, lastSequence: 0, displayedChunks: 0 };
    const requestId = userMessageIdForAssistant(messageId);
    const request = requestId ? retryableRequests.get(requestId) : undefined;
    if (request) request.continuation = continuation;
    return continuation;
  }

  function connectRun(run: ChatRunStart, messageId: string, allowRequestRetry = false, peekOnFirstConnect = false): void {
    connectContinuation(rememberRun(run.runId, messageId, allowRequestRetry), run, peekOnFirstConnect);
  }

  function connectContinuation(continuation: StreamContinuation, initial?: ChatRunStart, peekOnFirstConnect = false): Promise<void> | void {
    closeActiveStream();
    retryableStream = null;
    const { runId, messageId, allowRequestRetry } = continuation;
    state.activeRun = { runId, messageId };
    if (state.workspaceSlug) {
      try { options.pendingStorage?.setItem(pendingRunKey(state.workspaceSlug), runId); } catch { /* Storage may be disabled. */ }
    }

    const recoverChat = options.chatClient.recoverChat;
    let socket: { handle?: AiDrawerStreamHandle; cancelPeek?: () => void } | undefined;
    let cancelRetry: (() => void) | undefined;
    let cancelRecoveryTimeout: (() => void) | undefined;
    let recovery: AbortController | undefined;
    let attempts = 0;
    const stream: AiDrawerStreamHandle = {
      close() {
        closeSocket();
        cancelRetry?.();
        cancelRecoveryTimeout?.();
        recovery?.abort();
      },
    };
    activeStream = stream;

    function closeSocket(): void {
      const current = socket;
      socket = undefined;
      current?.cancelPeek?.();
      current?.handle?.close();
    }

    function stopWithError(message: string, canRetry: boolean, code?: string): void {
      state.sending = false;
      state.progressHint = null;
      state.sendError = message;
      state.retryableMessageId = !recoverChat && allowRequestRetry ? userMessageIdForAssistant(messageId) : null;
      settleRunCompletion(runId, Object.assign(new Error(message), { code }));
      clearRun(runId);
      closeActiveStream();
      if (canRetry) {
        retryableStream = continuation;
        state.streamStatus = "retryable";
      }
      if (code && TERMINAL_DEAD_RUN_CODES.has(code)) {
        // 原轮确定终结且服务端证明无在途写：重生成安全，但仍须用户亲手点。
        // 原请求不在册（刷新后未恢复）则不给入口——重生成需要原提问原文。
        const uid = userMessageIdForAssistant(messageId);
        state.regenerateMessageId = uid && retryableRequests.has(uid) ? uid : null;
        retryableStream = null;
        if (state.streamStatus === "retryable") state.streamStatus = null;
      }
      emitChange();
    }

    function scheduleReconnect(fallbackMessage = aiZh.runtimeMessage.interrupted, opts?: { restart?: boolean }): void {
      closeSocket();
      if (!recoverChat) {
        stopWithError(fallbackMessage, false);
        return;
      }
      // 1012（service restart）：服务端主动宣告重启，新进程/桥接已就绪——
      // 立即恢复（加 0-250ms 抖动防齐步），且不消耗退避预算。
      if (opts?.restart) {
        state.streamStatus = "reconnecting";
        cancelRetry = scheduleTimeout(() => void recover(), Math.floor(Math.random() * 250));
        emitChange();
        return;
      }
      const delay = STREAM_RETRY_DELAYS_MS[attempts];
      if (delay === undefined) {
        stopWithError(aiZh.runtimeMessage.streamRetryExhausted, true);
        return;
      }
      attempts += 1;
      state.streamStatus = "reconnecting";
      cancelRetry = scheduleTimeout(() => void recover(), delay);
      emitChange();
    }

    async function recover(): Promise<void> {
      if (activeStream !== stream || !recoverChat) return;
      const controller = new AbortController();
      recovery = controller;
      try {
        if (globalThis.document?.visibilityState === "hidden") await waitUntilVisible(controller.signal);
        cancelRecoveryTimeout = scheduleTimeout(() => controller.abort(), STREAM_RECOVERY_TIMEOUT_MS);
        const run = await recoverChat(runId, controller.signal);
        if (activeStream === stream) attach(run);
      } catch (error) {
        if (activeStream !== stream) return;
        const status = httpStatus(error);
        const code = errorCode(error);
        // 歧义 409（chat-run-not-running）：结果未知——旧轮可能仍挂起或写已提交，
        // 与网络抖动同等处理：继续核对原轮，绝不进终态放行重生成（dot 复审 #798）。
        if (code === "chat-run-not-running") {
          scheduleReconnect();
        } else if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
          recordAuthorizationChange(messageId, error);
          stopWithError(aiErrorMessage(error), status === 401 || status === 403, code);
        } else {
          scheduleReconnect();
        }
      } finally {
        cancelRecoveryTimeout?.();
        recovery = undefined;
        cancelRecoveryTimeout = undefined;
      }
    }

    function attach(run: ChatRunStart, allowPeek = false): void {
      if (run.runId !== runId) throw new Error("Unexpected chat run");
      if (run.result) {
        handleStreamEvent(run.result, messageId, allowRequestRetry);
        return;
      }
      const resumedIntent = continuation.resumedIntent;
      if (run.suspended) {
        const recoveredKey = run.suspended.suspendKey ?? `${runId}|${run.suspended.kind}`;
        if (resumedIntent && intentKey(resumedIntent) !== recoveredKey) markIntentDismissed(resumedIntent);
        handleStreamEvent({ kind: "suspend", runId, payload: run.suspended }, messageId, allowRequestRetry);
        return;
      }
      if (resumedIntent) {
        if (pendingRunCompletion?.runId !== runId) markIntentDismissed(resumedIntent);
        else if (!pendingRunCompletion.waitForReply) settleRunCompletion(runId);
        emitChange();
      }
      // 滚动发布期间，旧服务端仍会从头回放当前执行段。按已显示的增量条数跳过前缀。
      let legacyReplay = continuation.displayedChunks;
      const connection: NonNullable<typeof socket> = {};
      socket = connection;
      const isCurrentSocket = () => activeStream === stream && socket === connection;
      const peek = options.chatClient.peekCompletedChat;
      if (allowPeek && peek) {
        const controller = new AbortController();
        let stopDeadline: (() => void) | undefined;
        const stopWait = scheduleTimeout(() => {
          if (!isCurrentSocket() || controller.signal.aborted || globalThis.document?.visibilityState === "hidden") return;
          stopDeadline = scheduleTimeout(() => controller.abort(), CHAT_FIRST_CONNECT_PEEK_TIMEOUT_MS);
          void (async () => {
            try {
              const result = await peek(runId, controller.signal);
              if (isCurrentSocket() && !controller.signal.aborted && result?.kind === "done" && result.runId === runId) {
                handleStreamEvent(result, messageId, allowRequestRetry);
              }
            } catch { /* 原流继续。失败、不确定或尚未交付均不抢占、不重发。 */ }
            finally { stopDeadline?.(); }
          })();
        }, CHAT_FIRST_CONNECT_PEEK_MS);
        connection.cancelPeek = () => {
          stopWait();
          stopDeadline?.();
          controller.abort();
        };
      }
      try {
        const handle = options.connectStream({
          url: run.streamUrl,
          streamToken: run.streamToken,
          afterSequence: continuation.lastSequence,
          afterSegment: continuation.segmentId,
          onOpen() {
            if (isCurrentSocket()) connection.cancelPeek?.();
          },
          onEvent(event) {
            if (!isCurrentSocket() || event.runId !== runId) return;
            connection.cancelPeek?.();
            if (typeof event.sequence === "number") {
              if (event.segmentId !== continuation.segmentId) {
                continuation.segmentId = event.segmentId;
                continuation.lastSequence = 0;
                continuation.displayedChunks = 0;
                legacyReplay = 0;
              }
              const terminal = event.kind === "done" || event.kind === "error";
              if (!terminal && event.sequence <= continuation.lastSequence) return;
              continuation.lastSequence = Math.max(event.sequence, continuation.lastSequence);
            } else if (event.kind === "chunk" && legacyReplay > 0) {
              legacyReplay -= 1;
              return;
            }
            if (event.kind === "chunk") continuation.displayedChunks += 1;
            const wasReconnecting = state.streamStatus === "reconnecting";
            state.streamStatus = null;
            handleStreamEvent(event, messageId, allowRequestRetry);
            if (wasReconnecting && event.kind === "ping") emitChange();
          },
          onClose(code) {
            if (isCurrentSocket()) scheduleReconnect(undefined, code === 1012 ? { restart: true } : undefined);
          },
          onIdleTimeout() {
            if (isCurrentSocket()) scheduleReconnect(STREAM_TIMEOUT_MESSAGE);
          },
        });
        if (isCurrentSocket()) connection.handle = handle;
        else handle.close();
      } catch {
        if (isCurrentSocket()) scheduleReconnect();
      }
    }

    if (initial) {
      attach(initial, peekOnFirstConnect);
      emitChange();
      return;
    }
    state.sending = true;
    state.sendError = null;
    state.retryableMessageId = null;
    state.streamStatus = "reconnecting";
    emitChange();
    return recover();
  }

  function handleStreamEvent(event: ChatStreamEvent, messageId: string, allowRequestRetry = false): void {
    if (event.kind === "ping") return;
    if (!state.activeRun || event.runId !== state.activeRun.runId) return;

    if (event.kind === "progress") {
      state.progressHint = event.progress;
      emitChange();
      return;
    }

    if (event.kind === "chunk") {
      const message = state.messages.find((item) => item.id === messageId);
      patchMessage(messageId, { content: `${message?.content ?? ""}${event.text}`, replyParts: undefined });
      emitChange();
      return;
    }

    if (event.kind === "done") {
      replaceMessage(messageId, event.message);
      if (event.toolCalls.length > 0) {
        state.toolCallsByMessageId = { ...state.toolCallsByMessageId, [event.message.id]: event.toolCalls };
      }
      state.sending = false;
      state.progressHint = null;
      settleRunCompletion(event.runId);
      dismissRun(event.runId);
      closeActiveStream();
      emitChange();
      return;
    }

    if (event.kind === "suspend") {
      const { payload } = event;
      const suspendKey = payload.suspendKey;
      const existing = state.pendingIntents.find((intent) =>
        intent.runId === event.runId && !intent.dismissed
        && (suspendKey ? intent.suspendKey === suspendKey : intent.suspendKey === undefined && intent.kind === payload.kind));
      const awaitingSameDecision = existing && pendingRunCompletion?.pendingIntent === existing;
      settleRunCompletion(event.runId, awaitingSameDecision ? new Error(aiZh.runtimeMessage.resumeNotAccepted) : undefined);
      state.sending = false;
      state.progressHint = null;
      closeActiveStream();
      if ((payload.kind === "ambiguous-candidates" || payload.kind === "resource-candidates")
        && (!Array.isArray(payload.candidates) || payload.candidates.length === 0)) {
        dismissRun(event.runId);
        patchMessage(messageId, {
          content: "",
          replyParts: [{ code: payload.kind === "resource-candidates" ? "noResources" : "noMatch" }],
        });
        emitChange();
        return;
      }
      if (existing) {
        if (payload.kind === "await-write-confirm" && payload.writeCommitted) {
          existing.writeCommitted = true;
          delete existing.writeUnconfirmed;
        }
        emitChange();
        return;
      }
      const key = suspendKey ? { suspendKey } : {};
      if (payload.kind === "authorization_changed") {
        const authorizationChange = { query: payload.query, restart: payload.restart, retryCause: payload.retryCause };
        state.pendingIntents = [...state.pendingIntents, { messageId, runId: event.runId, ...key, kind: "authorization_changed",
          authorizationChange, dismissed: false }];
        patchMessage(messageId, { content: "", replyParts: [{ code: researchPauseNotice(authorizationChange) }] });
      } else if (event.payload.kind === "ambiguous-candidates" || event.payload.kind === "resource-candidates") {
        state.pendingIntents = [
          ...state.pendingIntents,
          {
            messageId,
            runId: event.runId,
            ...key,
            kind: event.payload.kind,
            candidates: event.payload.candidates,
            dismissed: false,
          },
        ];
        const message = state.messages.find((item) => item.id === messageId);
        if (message && !message.content.trim()) {
          patchMessage(messageId, {
            replyParts: [{ code: payload.kind === "resource-candidates" ? "chooseResource" : "chooseCandidate" }],
          });
        }
      } else if (event.payload.kind === "manual-research") {
        state.pendingIntents = [
          ...state.pendingIntents,
          {
            messageId,
            runId: event.runId,
            ...key,
            kind: "manual-research",
            research: {
              sessionId: event.payload.sessionId,
              query: event.payload.query,
              resourceType: event.payload.resourceType,
            },
            dismissed: false,
          },
        ];
        const message = state.messages.find((item) => item.id === messageId);
        if (message && !message.content.trim()) {
          patchMessage(messageId, {
            replyParts: [{ code: "manualResearchNeeded" }],
          });
        }
      } else if (event.payload.kind === "await-write-confirm") {
        const intent = event.payload.intent;
        state.pendingIntents = [
          ...state.pendingIntents,
          {
            messageId,
            runId: event.runId,
            ...key,
            kind: event.payload.kind,
            ...(intent.type === "row-patch-proposal" || intent.type === "record-write-proposal"
              ? { proposal: intent }
              : {}),
            ...(intent.type === "dashboard-draft" ? { dashboardDraft: intent } : {}),
            ...(event.payload.writeCommitted ? { writeCommitted: true } : {}),
            dismissed: false,
          },
        ];
      }
      emitChange();
      return;
    }

    if (event.kind === "error") {
      state.sending = false;
      state.progressHint = null;
      notifyQuota(apiNotice(event));
      state.sendError = aiErrorMessage(event);
      state.retryableMessageId = allowRequestRetry ? userMessageIdForAssistant(messageId) : null;
      settleRunCompletion(event.runId, new Error(state.sendError));
      clearRun(event.runId);
      closeActiveStream();
      emitChange();
    }
  }

  function recordAuthorizationChange(messageId: string, error: unknown): void {
    if (errorCode(error) !== "authorization_changed") return;
    const index = state.messages.findIndex(m => m.id === messageId);
    // 只带用户问题开启新窗口；历史助手答案和引用从不自动成为研究输入。
    const query = state.messages.slice(0, index).reverse().find(m => m.role === "user")?.content ?? "";
    markPendingDismissed(messageId);
    state.pendingIntents.push({ messageId, runId: state.activeRun?.runId ?? "", kind: "authorization_changed", dismissed: false,
      authorizationChange: { query, restart: true } });
  }

  async function continueResearch(messageId: string, action: "research-retry" | "research-continue-current", suspendKey?: string): Promise<void> {
    const pending = findIntent(messageId, suspendKey, "authorization_changed");
    if (!pending?.authorizationChange || !canSendMessage()) return;
    const generation = workspaceGeneration;
    try {
      if (pending.authorizationChange.restart) {
        const context = state.messages.find(m => m.id === messageId)?.context ?? createDefaultAiContextSnapshot();
        releaseRun(pending.runId);
        await sendMessage(pending.authorizationChange.query, context, { composerMode: "resource-search" });
        if (!isCurrentWorkspace(generation)) return;
        if (state.sendError) throw new Error(state.sendError);
        markIntentDismissed(pending);
      } else {
        await resumePendingIntent(pending, { kind: action });
      }
    } catch (error) {
      if (!isCurrentWorkspace(generation)) return;
      state.sending = false;
      state.sendError = aiErrorMessage(error);
    }
    emitChange();
  }

  function dismissPendingIntent(messageId: string, suspendKey?: string): void {
    if (!canSendMessage()) return;
    const intents = state.pendingIntents.filter((intent) =>
      intent.messageId === messageId && !intent.dismissed,
    );
    const pending = suspendKey === undefined && intents.length === 1
      ? intents[0]
      : intents.find((intent) => intentKey(intent) === suspendKey);
    if (!pending) return;

    markIntentDismissed(pending);
    if (!state.pendingIntents.some((intent) => intent.runId === pending.runId && !intent.dismissed)) {
      releaseRun(pending.runId);
    }
    emitChange();
  }

  async function chooseCandidate(messageId: string, candidateId: string, suspendKey?: string): Promise<void> {
    if (!canSendMessage()) return;
    const pending = state.pendingIntents.find((intent) =>
      intent.messageId === messageId
      && !intent.dismissed
      && (intent.kind === "ambiguous-candidates" || intent.kind === "resource-candidates")
      && intentKey(intent) === (suspendKey ?? `${intent.runId}|${intent.kind}`),
    );
    if (!pending) return;
    const generation = workspaceGeneration;

    const decision: ResumeDecision = pending.kind === "resource-candidates"
      ? { kind: "resource-candidates-chosen", resourceIds: [candidateId] }
      : { kind: "candidate-chosen", candidateId };

    try {
      await resumePendingIntent(pending, decision);
    } catch (error) {
      if (!isCurrentWorkspace(generation)) return;
      state.sendError = aiErrorMessage(error);
      emitChange();
    }
  }

  /** 在受理结果不明时只读取原 run。写确认卡等待回复终态，其他卡按受理结果关闭。 */
  async function resumePendingIntent(pending: PendingAiIntent, decision: ResumeDecision, waitForReply = false): Promise<void> {
    const { runId, messageId } = pending;
    const generation = workspaceGeneration;
    const controller = new AbortController();
    const completion = new Promise<void>((resolve, reject) => {
      pendingRunCompletion = { runId, pendingIntent: pending, waitForReply, resolve, reject };
    });
    const operation = pendingRunCompletion;
    const stillWaiting = () => isCurrentWorkspace(generation) && pendingRunCompletion === operation;
    let cancelHttpTimeout: (() => void) | undefined;

    state.sending = true;
    state.sendError = null;
    state.progressHint = ROUTING_HINT;
    emitChange();

    const attachResumption = (initial?: ChatRunStart) => {
      const continuation = rememberRun(runId, messageId);
      continuation.resumedIntent = pending;
      return connectContinuation(continuation, initial);
    };

    const resumeOrRecover = async () => {
      if (!stillWaiting()) return;
      if (retryableStream?.runId === runId) {
        await connectContinuation(retryableStream);
        return;
      }

      cancelHttpTimeout = scheduleTimeout(() => controller.abort(), STREAM_RECOVERY_TIMEOUT_MS);
      let run: ChatRunStart;
      try {
        run = await options.chatClient.resumeChat(runId, decision, pending.suspendKey, controller.signal);
      } catch (error) {
        if (!stillWaiting()) return;
        if (!options.chatClient.recoverChat || !needsResumeRecovery(error)) throw error;
        cancelHttpTimeout();
        await attachResumption();
        return;
      } finally {
        cancelHttpTimeout();
      }
      if (stillWaiting()) attachResumption(run);
    };

    try {
      await Promise.race([completion, resumeOrRecover().then(() => completion)]);
    } catch (error) {
      if (!isCurrentWorkspace(generation)) return;
      recordAuthorizationChange(messageId, error);
      state.sending = false;
      state.progressHint = null;
      emitChange();
      // 保留服务端具名 code：栅栏 409（chat-write-fence-*）由卡片据此标 stale 终态，
      // 而非红色 error——「该 suspend 已落定」是预期结果，重试永远不可能成功。
      const mapped = new Error(aiErrorMessage(error));
      const code = errorCode(error);
      if (code) (mapped as Error & { code?: string }).code = code;
      throw mapped;
    } finally {
      cancelHttpTimeout?.();
      controller.abort();
      if (pendingRunCompletion === operation) pendingRunCompletion = null;
    }
  }

  async function resumeWrite(messageId: string, decision: "write-confirmed" | "write-rejected", suspendKey?: string): Promise<void> {
    const pending = findIntent(messageId, suspendKey, "await-write-confirm");
    if (!pending || pending.writeUnconfirmed || !canSendMessage() || (pending.writeCommitted && decision !== "write-confirmed")) return;
    await resumePendingIntent(pending, { kind: decision }, true);
  }

  /**
   * PG-1 提案卡确认写：走服务端受栅栏写端点。
   *
   * 与旧路径的差别不在「写不写」，而在**谁判定这次确认还有效**：服务端在同一事务里
   * 消费该 suspend 并落业务数据，已消费 / run 已终态一律具名 409、零写入。
   * 浏览器不再先写后 resume，因此第二标签页的迟到确认碰不到业务行。
   *
   * 写成功后才 resume（write-confirmed）；写被拒时把具名文案上抛给卡片，卡片保留，
   * 用户可改勾选重试或全部忽略——绝不出现「显示成功但库里没写」的静默路径。
   */
  async function confirmProposalWrite(input: {
    messageId: string;
    suspendKey: string;
    values: Record<string, unknown>;
  }): Promise<RowPatchWriteResult> {
    const pending = findIntent(input.messageId, input.suspendKey, "await-write-confirm");
    const writeProposal = options.chatClient.writeProposal;
    if (pending?.writeUnconfirmed) return { ok: false, message: aiZh.runtimeMessage.proposalUnconfirmed, unconfirmed: true };
    if (!pending?.proposal || pending.writeCommitted || !writeProposal) {
      return { ok: false, message: aiZh.runtimeMessage.proposalExpired };
    }
    if (!canSendMessage()) return { ok: false, message: aiZh.runtimeMessage.busy };
    const generation = workspaceGeneration;
    const proposal = pending.proposal;
    state.sending = true;
    emitChange();
    try {
      const receipt = await writeProposal({ runId: pending.runId, suspendKey: input.suspendKey, intent: proposal, values: input.values });
      if (!receipt || typeof receipt.created !== "boolean" || !receipt.written ||
          typeof receipt.written !== "object" || Array.isArray(receipt.written)) {
        throw { code: WORKBOOK_WRITE_UNCONFIRMED };
      }
    } catch (error) {
      // 具名栅栏拒绝（已消费 / run 终态）标 stale：卡片显示为已处理终态，不诱导重试。
      const code = errorCode(error);
      const stale = code !== undefined && chatWriteFenceMessage(code) !== null;
      if (isWorkbookWriteArchived(error)) return { ok: false, message: aiZh.runtimeMessage.proposalArchived };
      // A lost receipt is not evidence of rollback. Keep the original proposal,
      // and wait for authoritative recovery rather than repeating the mutation.
      if (!stale && (isWriteOutcomeUnconfirmed(error) || httpStatus(error) === undefined)) {
        if (isCurrentWorkspace(generation)) pending.writeUnconfirmed = true;
        return { ok: false, message: aiZh.runtimeMessage.proposalUnconfirmed, unconfirmed: true };
      }
      return { ok: false, message: aiErrorMessage(error), ...(stale ? { stale: true } : {}) };
    } finally {
      if (isCurrentWorkspace(generation)) {
        state.sending = false;
        emitChange();
      }
    }
    return isCurrentWorkspace(generation) ? { ok: true } : { ok: false, message: aiZh.runtimeMessage.proposalExpired, stale: true };
  }

  /** 与 resumeWrite 同语义：成功才 dismiss 检索卡并重连 stream；失败上抛，检索卡保留可重试。 */
  async function finishResearch(messageId: string, resourceIds: string[], suspendKey?: string): Promise<void> {
    const pending = findIntent(messageId, suspendKey, "manual-research");
    if (!pending || resourceIds.length === 0 || !canSendMessage()) return;
    await resumePendingIntent(pending, { kind: "manual-research-completed", resourceIds });
  }

  async function sendMessage(
    message: string,
    contextSnapshot: AiDrawerContextSnapshot,
    sendOptions?: { composerMode?: AiComposerMode },
  ): Promise<void> {
    const content = message.trim();
    if (!content || !canSendMessage()) return;
    const generation = workspaceGeneration;
    if (state.activeRun) dismissRun(state.activeRun.runId);
    retryableStream = null;
    state.streamStatus = null;

    state.workspaceSlug = contextSnapshot.workspaceSlug ?? state.workspaceSlug;
    const userMessage: AiChatMessage = {
      id: createId(),
      role: "user",
      content,
      createdAt: now(),
      context: contextSnapshot,
    };
    const assistantMessage: AiChatMessage = {
      id: createId(),
      role: "assistant",
      content: "",
      createdAt: now(),
      context: contextSnapshot,
    };

    retryableRequests.set(userMessage.id, {
      message: content,
      contextSnapshot,
      workspaceSlug: state.workspaceSlug,
      ...(sendOptions?.composerMode ? { composerMode: sendOptions.composerMode } : {}),
      assistantMessageId: assistantMessage.id,
      idempotencyKey: createId(),
    });

    state.messages = [...state.messages, userMessage, assistantMessage];
    state.sending = true;
    state.sendError = null;
    state.retryableMessageId = null;
    state.progressHint = ROUTING_HINT;
    emitChange();

    try {
      const run = await options.chatClient.startChat({
        message: content,
        contextSnapshot,
        ...(sendOptions?.composerMode ? { composerMode: sendOptions.composerMode } : {}),
        idempotencyKey: retryableRequests.get(userMessage.id)?.idempotencyKey,
      });
      if (!isCurrentWorkspace(generation)) return;
      retryableRequests.get(userMessage.id)!.runId = run.runId;
      connectRun(run, assistantMessage.id, true, true);
    } catch (error) {
      if (!isCurrentWorkspace(generation)) return;
      state.sending = false;
      state.progressHint = null;
      state.sendError = aiErrorMessage(error);
      state.retryableMessageId = userMessage.id;
      state.messages = state.messages.filter((item) => item.id !== assistantMessage.id);
      emitChange();
    }
  }

  async function retryMessage(messageId: string): Promise<void> {
    const request = retryableRequests.get(messageId);
    if (!request || request.workspaceSlug !== state.workspaceSlug || state.activeRun || !canSendMessage()) return;
    if (request.continuation && options.chatClient.recoverChat
      && state.messages.some((message) => message.id === request.continuation?.messageId)) {
      await connectContinuation(request.continuation);
      return;
    }
    const generation = workspaceGeneration;

    const assistantMessage: AiChatMessage = {
      id: createId(),
      role: "assistant",
      content: "",
      createdAt: now(),
      context: request.contextSnapshot,
    };
    const previousAssistantMessageId = request.assistantMessageId;
    request.assistantMessageId = assistantMessage.id;
    // 批准方案（2026-12-11）：重新生成不覆盖——有内容的半截回答原样保留可追溯，
    // 新回答作为新消息追加；只有从未收到内容的空壳才移除，避免空消息占位。
    const previousHadContent = state.messages.some(
      (item) => item.id === previousAssistantMessageId && item.content.trim().length > 0,
    );
    state.messages = [
      ...state.messages.filter((item) => item.id !== previousAssistantMessageId || previousHadContent),
      assistantMessage,
    ];
    state.sending = true;
    state.sendError = null;
    state.retryableMessageId = null;
    state.progressHint = ROUTING_HINT;
    emitChange();

    try {
      const run = request.runId && options.chatClient.recoverChat
        ? await options.chatClient.recoverChat(request.runId)
        : await options.chatClient.startChat({
        message: request.message,
        contextSnapshot: request.contextSnapshot,
        ...(request.composerMode ? { composerMode: request.composerMode } : {}),
        idempotencyKey: request.idempotencyKey,
      });
      if (!isCurrentWorkspace(generation)) return;
      request.runId = run.runId;
      connectRun(run, assistantMessage.id, true);
    } catch (error) {
      if (!isCurrentWorkspace(generation)) return;
      state.sending = false;
      state.progressHint = null;
      state.sendError = aiErrorMessage(error);
      state.retryableMessageId = messageId;
      state.messages = state.messages.filter((item) => item.id !== assistantMessage.id);
      emitChange();
    }
  }

  async function retryStream(): Promise<void> {
    if (!retryableStream || !canSendMessage()) return;
    await connectContinuation(retryableStream);
  }

  /**
   * 一键重新生成（dot 复核 #798）：仅原轮确定终结后可用——摘 continuation 强制新 run，
   * 换新幂等键（重新生成是新一轮计费，不复用已终结 run 的键）；
   * 半截回答由 retryMessage 的保留逻辑原样留在消息列表，新回答追加为新消息。
   */
  async function regenerateMessage(messageId: string): Promise<void> {
    if (state.regenerateMessageId !== messageId || state.activeRun || !canSendMessage()) return;
    const request = retryableRequests.get(messageId);
    if (!request) return;
    request.continuation = undefined;
    request.runId = undefined;
    request.idempotencyKey = createId();
    state.regenerateMessageId = null;
    await retryMessage(messageId);
  }

  function invalidateWorkspaceWork(): void {
    workspaceGeneration += 1;
    closeActiveStream();
    retryableStream = null;
    if (pendingRunCompletion) {
      settleRunCompletion(pendingRunCompletion.runId, new Error(aiZh.runtimeMessage.interrupted));
    }
    state.activeRun = null;
    state.sending = false;
    state.sendError = null;
    state.progressHint = null;
    state.pendingIntents = state.pendingIntents.map((intent) => ({ ...intent, dismissed: true }));
    state.retryableMessageId = null;
    state.regenerateMessageId = null;
  }

  function syncWorkspace(workspaceSlug: string | null | undefined): void {
    const nextSlug = workspaceSlug ?? null;
    if (disposed || state.workspaceSlug === nextSlug) return;
    invalidateWorkspaceWork();
    state.workspaceSlug = nextSlug;
    const runId = nextSlug ? pendingRun(nextSlug, options.pendingStorage) : null;
    if (runId && options.chatClient.recoverChat) {
      const existing = [...retryableRequests].find(([, request]) => request.runId === runId && request.workspaceSlug === nextSlug);
      const id = existing?.[0] ?? createId();
      if (!existing) {
        const contextSnapshot = { ...createDefaultAiContextSnapshot(), workspaceSlug: nextSlug ?? undefined };
        retryableRequests.set(id, { runId, message: "", contextSnapshot, workspaceSlug: nextSlug, assistantMessageId: createId(), idempotencyKey: createId() });
      }
      state.retryableMessageId = id;
      state.sendError = aiZh.runtimeMessage.previousRun;
    }
    emitChange();
  }

  return {
    snapshot: cloneState,
    canSendMessage,
    appendLocalExchange(userContent, assistantContent) {
      const context = createDefaultAiContextSnapshot();
      state.messages = [
        ...state.messages,
        { id: createId(), role: "user", content: userContent, createdAt: now(), context },
        { id: createId(), role: "assistant", content: assistantContent, createdAt: now(), context },
      ];
      state.sendError = null;
      state.retryableMessageId = null;
      emitChange();
    },
    sendMessage,
    chooseCandidate,
    dismissPendingIntent,
    resumeWrite,
    confirmProposalWrite,
    continueResearch,
    finishResearch,
    retryMessage,
    retryStream,
    regenerateMessage,
    syncWorkspace,
    dispose() {
      disposed = true;
      invalidateWorkspaceWork();
      emitChange();
    },
  };
}
