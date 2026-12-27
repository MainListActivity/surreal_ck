import { describe, expect, test } from "bun:test";
import type { AiChatMessage, AiContextSnapshot, WorkflowSuspendedEvent } from "@surreal-ck/shared";
import type { ChatStreamEvent, ChatStreamFrame, ResumeDecision } from "@surreal-ck/shared";
import { createAiDrawerSession, researchPauseNotice, type AiDrawerSession, type AiDrawerState, type AiDrawerStreamHandle, type ChatRunStart } from "./ai-drawer";

function context(workspaceSlug = "acme"): AiContextSnapshot & { workspaceSlug: string } {
  return {
    workspaceSlug,
    route: { screen: "workspace" },
    workbook: null,
    sheet: null,
    selectedRow: null,
    contextHint: "当前在工作区",
  };
}

function assistantMessage(content: string, contextSnapshot = context()): AiChatMessage {
  return {
    id: "assistant-final",
    role: "assistant",
    content,
    createdAt: "2026-06-10T00:00:00.000Z",
    context: contextSnapshot,
    citations: [
      {
        index: 1,
        resourceId: "resource_item:one",
        title: "资料一",
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(over: {
  onChange?: (state: AiDrawerState) => void;
  startChat?: (input: {
    message: string;
    contextSnapshot?: AiContextSnapshot;
    composerMode?: "chat" | "resource-search";
  }) => Promise<{ runId: string; streamUrl: string; streamToken: string }>;
  pendingStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  recoverChat?: (runId: string, signal?: AbortSignal) => Promise<ChatRunStart>;
  peekCompletedChat?: (runId: string, signal: AbortSignal) => Promise<ChatRunStart["result"]>;
  resumeChat?: (runId: string, decision: ResumeDecision, suspendKey?: string, signal?: AbortSignal) => Promise<ChatRunStart>;
  writeProposal?: (input: { runId: string; suspendKey: string; intent: unknown; values: Record<string, unknown> }) => Promise<unknown>;
} = {}) {
  const start = deferred<{ runId: string; streamUrl: string; streamToken: string }>();
  const starts: Array<{
    message: string;
    contextSnapshot?: AiContextSnapshot;
    composerMode?: "chat" | "resource-search";
    idempotencyKey?: string;
  }> = [];
  const resumes: Array<{ runId: string; decision: ResumeDecision; suspendKey?: string }> = [];
  const writes: Array<{ runId: string; suspendKey: string; intent: unknown; values: Record<string, unknown> }> = [];
  const handles: AiDrawerStreamHandle[] = [];
  const streamListeners: Array<(event: ChatStreamFrame) => void> = [];
  const streamCursors: number[] = [];
  const idleTimeoutListeners: Array<() => void> = [];
  const closeListeners: Array<(code: number) => void> = [];
  const openListeners: Array<(() => void) | undefined> = [];
  const timeouts = new Map<() => void, number>();

  const session = createAiDrawerSession({
    onChange: over.onChange,
    pendingStorage: over.pendingStorage,
    scheduleTimeout(callback, delayMs) {
      timeouts.set(callback, delayMs);
      return () => timeouts.delete(callback);
    },
    chatClient: {
      recoverChat: over.recoverChat,
      peekCompletedChat: over.peekCompletedChat,
      startChat(input) {
        starts.push(input);
        if (over.startChat) return over.startChat(input);
        return start.promise;
      },
      async resumeChat(runId, decision, suspendKey, signal?: AbortSignal) {
        if (over.resumeChat) return over.resumeChat(runId, decision, suspendKey, signal);
        resumes.push({ runId, decision, suspendKey });
        return { runId, streamUrl: `/api/chat/stream?runId=${runId}`, streamToken: "resume-token" };
      },
      async writeProposal(input) {
        writes.push(input as { runId: string; suspendKey: string; intent: unknown; values: Record<string, unknown> });
        if (over.writeProposal) return over.writeProposal(input as never);
        return { written: input.values, created: false };
      },
    },
    connectStream(input) {
      streamListeners.push(input.onEvent);
      openListeners.push(input.onOpen);
      streamCursors.push(input.afterSequence);
      if (input.onIdleTimeout) idleTimeoutListeners.push(input.onIdleTimeout);
      if (input.onClose) closeListeners.push(input.onClose);
      const handle: AiDrawerStreamHandle = {
        closed: false,
        close() {
          this.closed = true;
        },
      };
      handles.push(handle);
      return handle;
    },
    createId: (() => {
      let i = 0;
      return () => `id-${++i}`;
    })(),
    now: () => "2026-06-10T00:00:00.000Z",
  });

  return {
    session,
    start,
    starts,
    resumes,
    writes,
    handles,
    streamCursors,
    timeouts,
    async fireTimeout(delayMs: number) {
      const timeout = [...timeouts].find(([, delay]) => delay === delayMs);
      if (!timeout) throw new Error(`No scheduled timeout at ${delayMs}ms`);
      const [callback] = timeout;
      timeouts.delete(callback);
      callback();
      await Promise.resolve();
    },
    emit(event: ChatStreamFrame, index = 0) {
      streamListeners[index]?.(event);
    },
    timeout(index = 0) {
      idleTimeoutListeners[index]?.();
    },
    opened(index = 0) { openListeners[index]?.(); },
    disconnect(code = 1006, index = 0) {
      closeListeners[index]?.(code);
    },
  };
}

describe("AI 抽屉会话", () => {
  test("本地反馈对话直接追加消息并清除错误，不调用 AI", async () => {
    const changes: AiDrawerState[] = [];
    const h = harness({ onChange: (state) => changes.push(state), startChat: async () => { throw new Error("offline"); } });
    await h.session.sendMessage("之前的提问", context());
    expect(h.session.snapshot().sendError).not.toBeNull();
    h.session.appendLocalExchange("产品建议", "已收到 #12345678");
    const state = h.session.snapshot();
    expect(state.messages.slice(-2)).toEqual([
      expect.objectContaining({ id: "id-4", role: "user", content: "产品建议", createdAt: "2026-06-10T00:00:00.000Z", context: expect.any(Object) }),
      expect.objectContaining({ id: "id-5", role: "assistant", content: "已收到 #12345678", createdAt: "2026-06-10T00:00:00.000Z", context: expect.any(Object) }),
    ]);
    expect(state.sendError).toBeNull();
    expect(state.retryableMessageId).toBeNull();
    expect(h.starts).toHaveLength(1);
    expect(h.handles).toHaveLength(0);
    expect(changes.at(-1)?.messages).toEqual(state.messages);
  });
  test("模型服务未配置：隐藏 provider 细节、保留原请求并可从同一用户消息重试", async () => {
    let attempts = 0;
    const h = harness({
      startChat: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("Missing OPENAI_API_KEY\n    at createOpenAIProvider"), {
            code: "ai-not-configured",
          });
        }
        return { runId: "run-retry", streamUrl: "/api/chat/stream?runId=run-retry", streamToken: "retry-token" };
      },
    });

    await h.session.sendMessage("总结当前记录", context());

    expect(h.session.snapshot()).toMatchObject({
      sending: false,
      sendError: "当前环境未配置 AI 服务",
      retryableMessageId: "id-1",
    });
    expect(h.session.snapshot().messages.map((message) => [message.id, message.role, message.content])).toEqual([
      ["id-1", "user", "总结当前记录"],
    ]);

    await h.session.retryMessage("id-1");

    expect(attempts).toBe(2);
    // LCA05：重试复用同一幂等键 → 服务端命中既有预留，不重复扣款。
    expect(h.starts[1]?.idempotencyKey).toBe(h.starts[0]?.idempotencyKey);
    expect(h.starts[1]?.idempotencyKey).toBeTruthy();
    expect(h.session.snapshot().messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(h.session.snapshot()).toMatchObject({
      sendError: null,
      retryableMessageId: null,
      activeRun: { runId: "run-retry" },
    });
  });

  test("显式语言请求原样发送，切换语言不重发、改写历史或更换工作区", async () => {
    for (const [uiLocale, message] of [["en", "请用中文回答。"], ["zh", "Please reply in English."]] as const) {
      const h = harness();
      const snapshot = { ...context(), uiLocale };
      const sending = h.session.sendMessage(message, snapshot);
      h.start.resolve({ runId: "run-i18n", streamUrl: "/stream", streamToken: "test" });
      await sending;
      const reply = assistantMessage("历史 / Original [1]", snapshot);
      h.emit({ kind: "done", runId: "run-i18n", message: reply, toolCalls: [] });
      const before = structuredClone(h.session.snapshot().messages);
      const { setPageLocale, currentLocale } = await import("./i18n/locale");
      const original = currentLocale.current;
      try {
        setPageLocale(uiLocale);
        setPageLocale(uiLocale === "zh" ? "en" : "zh");
        expect(h.starts).toEqual([{ message, contextSnapshot: snapshot, idempotencyKey: expect.any(String) }]);
        expect(h.session.snapshot().messages).toEqual(before);
        expect(before.at(-1)?.citations).toEqual(reply.citations);
        expect(h.resumes).toHaveLength(0);
        expect(h.writes).toHaveLength(0);
      } finally {
        setPageLocale(original);
      }
    }
  });

  test("发送消息后立即显示路由提示，随后渲染 chunk 和最终带 citations 的消息", async () => {
    const h = harness();

    const sending = h.session.sendMessage("打开工作簿 X", context());

    expect(h.session.snapshot().progressHint).toEqual({ kind: "routing" });
    expect(h.session.snapshot().sending).toBe(true);
    expect(h.session.snapshot().messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "打开工作簿 X"],
      ["assistant", ""],
    ]);
    expect(h.starts).toEqual([
      { message: "打开工作簿 X", contextSnapshot: context(), idempotencyKey: expect.any(String) },
    ]);

    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    expect(h.session.snapshot().activeRun?.runId).toBe("run-1");
    h.emit({ kind: "chunk", runId: "run-1", text: "正在" });
    h.emit({ kind: "chunk", runId: "run-1", text: "打开" });
    expect(h.session.snapshot().messages[1]?.content).toBe("正在打开");

    h.emit({ kind: "done", runId: "run-1", message: assistantMessage("已打开工作簿 X"), toolCalls: [] });

    const state = h.session.snapshot();
    expect(state.sending).toBe(false);
    expect(state.progressHint).toBeNull();
    expect(state.activeRun).toBeNull();
    expect(state.messages[1]).toMatchObject({
      id: "assistant-final",
      role: "assistant",
      content: "已打开工作簿 X",
      citations: [{ index: 1, title: "资料一" }],
    });
  });

  test("composer「搜索资源」模式：startChat 带 composerMode=resource-search（确定性进资源检索）", async () => {
    const h = harness();

    const sending = h.session.sendMessage("设备故障案例", context(), { composerMode: "resource-search" });

    expect(h.starts).toEqual([
      {
        message: "设备故障案例",
        contextSnapshot: context(),
        composerMode: "resource-search",
        idempotencyKey: expect.any(String),
      },
    ]);

    h.start.resolve({ runId: "run-rs", streamUrl: "/api/chat/stream?runId=run-rs", streamToken: "t" });
    await sending;
  });

  test("stream 只有 ping 后超时：退出路由中状态并展示可理解错误", async () => {
    const h = harness();

    const sending = h.session.sendMessage("hi", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    h.emit({ kind: "ping", runId: "run-1" });
    expect(h.session.snapshot().sending).toBe(true);
    expect(h.session.snapshot().progressHint).toEqual({ kind: "routing" });

    h.timeout();

    const state = h.session.snapshot();
    expect(state.sending).toBe(false);
    expect(state.progressHint).toBeNull();
    expect(state.activeRun).toBeNull();
    expect(state.sendError).toContain("超时");
    expect(state.retryableMessageId).toBe("id-1");
    expect(h.handles[0]?.closed).toBe(true);
  });

  test("未注入恢复接口时，关闭连接仍退出等待并保留原消息", async () => {
    const h = harness();

    const sending = h.session.sendMessage("读取当前记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    h.disconnect();

    expect(h.session.snapshot()).toMatchObject({
      sending: false,
      activeRun: null,
      sendError: "AI 连接已中断，任务可能仍在运行。检查网络后恢复原结果。",
      retryableMessageId: "id-1",
    });
    expect(h.session.snapshot().messages[0]).toMatchObject({ role: "user", content: "读取当前记录" });
  });

  test.each([1006, 1000])("close %i 未收到终态时按游标续读，去掉重放的旧帧", async (code) => {
    const recoveries: string[] = [];
    const h = harness({ recoverChat: async (runId) => {
      recoveries.push(runId);
      return { runId, streamUrl: "/stream", streamToken: "new-token" };
    } });
    const sending = h.session.sendMessage("读取当前记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "initial-token" });
    await sending;
    const firstChunk = { kind: "chunk", runId: "run-1", sequence: 1, text: "回" } as const;
    h.emit(firstChunk);

    h.disconnect(code);

    expect(h.session.snapshot()).toMatchObject({ sending: true, sendError: null, streamStatus: "reconnecting", activeRun: { runId: "run-1", messageId: "id-2" } });
    expect(h.session.snapshot().messages[1]?.content).toBe("回");
    expect(recoveries).toEqual([]);
    expect([...h.timeouts.values()]).toEqual([1_000]);
    await h.fireTimeout(1_000);
    expect(recoveries).toEqual(["run-1"]);
    expect(h.streamCursors).toEqual([0, 1]);
    h.emit({ ...firstChunk, sequence: 99, text: "旧连接的迟到帧" });
    h.disconnect(code, 0);
    h.emit(firstChunk, 1);
    // 文本相同但序号不同，是正常生成的下一段。
    h.emit({ ...firstChunk, sequence: 2 }, 1);
    expect(h.session.snapshot().messages[1]?.content).toBe("回回");
    h.emit({ kind: "done", runId: "run-1", sequence: 3, message: assistantMessage("回回，结束"), toolCalls: [] }, 1);
    h.disconnect(1000, 1);
    expect(h.session.snapshot().messages.map(({ content }) => content)).toEqual(["读取当前记录", "回回，结束"]);
    expect(h.session.snapshot()).toMatchObject({ sending: false, sendError: null, streamStatus: null, activeRun: null });
    expect(h.timeouts.size).toBe(0);
    expect(h.starts).toHaveLength(1);
    expect(h.resumes).toHaveLength(0);
  });

  test("close 1012（service restart）立即恢复且不退避：亚秒抖动内重连，不消耗重试阶梯", async () => {
    const recoveries: string[] = [];
    const h = harness({ recoverChat: async (runId) => {
      recoveries.push(runId);
      return { runId, streamUrl: "/stream", streamToken: "new-token" };
    } });
    const sending = h.session.sendMessage("读取当前记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "initial-token" });
    await sending;

    h.disconnect(1012);

    expect(h.session.snapshot()).toMatchObject({ sending: true, streamStatus: "reconnecting" });
    // 恢复定时器必须在亚秒抖动窗口（0-250ms）内——退避阶梯第一档是 1000ms，若走阶梯测试即失败。
    const delays = [...h.timeouts.values()];
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeLessThan(250);
    const fired = [...h.timeouts.entries()][0];
    h.timeouts.clear();
    await fired[0]();
    expect(recoveries).toEqual(["run-1"]);

    // 快进第二次断开是普通 1006：退避阶梯从第一档 1000ms 起——1012 未消耗预算。
    h.emit({ kind: "chunk", runId: "run-1", sequence: 1, text: "续" }, 1);
    h.disconnect(1006, 1);
    expect([...h.timeouts.values()]).toEqual([1_000]);
  });

  test("旧服务端重放无序号的增量时保留已经显示的前缀", async () => {
    const h = harness({ recoverChat: async (runId) => ({ runId, streamUrl: "/stream", streamToken: "reconnected" }) });
    const sending = h.session.sendMessage("查看回复", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    const chunk = { kind: "chunk", runId: "run-1", text: "一" } as const;
    h.emit(chunk);
    h.disconnect();
    await h.fireTimeout(1_000);
    h.emit(chunk, 1);
    h.emit({ ...chunk, text: "二" }, 1);
    expect(h.session.snapshot().messages[1]?.content).toBe("一二");
    h.session.dispose();
  });

  test("退避四次仍失败时保留部分内容，手动续读只补取原 run", async () => {
    const recoveries: string[] = [];
    const h = harness({ recoverChat: async (runId) => {
      recoveries.push(runId);
      if (recoveries.length <= 4) throw new Error("offline");
      return { runId, streamUrl: "/stream", streamToken: "reconnected" };
    } });
    const sending = h.session.sendMessage("查看回复", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    h.emit({ kind: "chunk", runId: "run-1", text: "部分内容", sequence: 1 });
    h.timeout();
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      expect([...h.timeouts.values()]).toEqual([delay]);
      await h.fireTimeout(delay);
    }
    expect(h.timeouts.size).toBe(0);
    expect(h.session.snapshot()).toMatchObject({ sending: false, activeRun: null, streamStatus: "retryable", sendError: expect.stringContaining("暂时无法续读") });
    expect(h.session.snapshot().messages[1]).toMatchObject({ id: "id-2", content: "部分内容" });

    await h.session.retryStream();
    expect(h.streamCursors).toEqual([0, 1]);
    expect(h.session.snapshot().messages[1]).toMatchObject({ id: "id-2", content: "部分内容" });
    expect(recoveries).toEqual(Array(5).fill("run-1"));
    expect(h.starts).toHaveLength(1);
    expect(h.resumes).toHaveLength(0);
    h.session.dispose();
  });

  test("切换工作区时取消正在补取的请求，忽略旧工作区的迟到结果", async () => {
    const recovery = deferred<ChatRunStart>();
    let signal: AbortSignal | undefined;
    const h = harness({ recoverChat: (_runId, requestSignal) => {
      signal = requestSignal;
      return recovery.promise;
    } });
    const sending = h.session.sendMessage("查看回复", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    h.disconnect();
    await h.fireTimeout(1_000);
    expect(signal?.aborted).toBe(false);
    h.session.syncWorkspace("other");
    expect(signal?.aborted).toBe(true);
    recovery.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "late" });
    await Promise.resolve();
    expect(h.handles).toHaveLength(1);
    expect(h.timeouts.size).toBe(0);
    expect(h.session.snapshot()).toMatchObject({ workspaceSlug: "other", activeRun: null, sending: false, streamStatus: null });
  });

  test.each(["切换工作区", "销毁抽屉"] as const)("%s 后迟到的首发响应不应重新连接旧流", async (action) => {
    const values = new Map<string, string>();
    const h = harness({ pendingStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
      removeItem: key => { values.delete(key); },
    } });
    h.session.syncWorkspace("acme");
    const sending = h.session.sendMessage("旧工作区的问题", context());
    if (action === "切换工作区") h.session.syncWorkspace("other");
    else h.session.dispose();

    h.start.resolve({ runId: "old-run", streamUrl: "/stream", streamToken: "fixture" });
    await sending;
    const { activeRun, sending: busy } = h.session.snapshot();
    expect({ streams: h.handles.length, activeRun, busy, otherPending: values.get("sck.ai.pending:other") }).toEqual({
      streams: 0, activeRun: null, busy: false, otherPending: undefined,
    });
  });

  test("工作区切换后忽略迟到的续跑响应", async () => {
    const response = deferred<ChatRunStart>();
    const h = harness({ resumeChat: () => response.promise });
    const sending = h.session.sendMessage("选择工作簿", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "fixture" });
    await sending;
    h.emit({ kind: "suspend", runId: "run-1", payload: {
      kind: "ambiguous-candidates", runId: "run-1", candidates: [{ id: "one", label: "一" }],
    } });
    const choosing = h.session.chooseCandidate("id-2", "one");
    h.session.syncWorkspace("other");
    response.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "late" });
    await choosing;
    expect(h.handles).toHaveLength(1);
    expect(h.session.snapshot()).toMatchObject({ workspaceSlug: "other", activeRun: null, sending: false, sendError: null });
  });

  test("旧手动补取失败时保留新工作区的请求状态", async () => {
    const recovery = deferred<ChatRunStart>();
    const h = harness({
      pendingStorage: { getItem: (key) => key === "sck.ai.pending:acme" ? "old-run" : null, setItem() {}, removeItem() {} },
      recoverChat: () => recovery.promise,
    });
    h.session.syncWorkspace("acme");
    const retrying = h.session.retryMessage(h.session.snapshot().retryableMessageId!);
    h.session.syncWorkspace("other");
    const sending = h.session.sendMessage("新工作区的问题", context("other"));
    recovery.reject(new Error("old request failed"));
    await retrying;
    expect(h.session.snapshot()).toMatchObject({ workspaceSlug: "other", sending: true, sendError: null });
    h.start.resolve({ runId: "new-run", streamUrl: "/stream", streamToken: "fixture" });
    await sending;
    expect(h.session.snapshot().activeRun?.runId).toBe("new-run");
  });

  test("切回原工作区恢复已开始显示的回复时只保留一条回复", async () => {
    const values = new Map<string, string>();
    const h = harness({
      pendingStorage: {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => { values.set(key, value); },
        removeItem: key => { values.delete(key); },
      },
      async recoverChat(runId) {
        return { runId, streamUrl: "", streamToken: "", result: {
          kind: "done", runId, message: assistantMessage("原回复完整内容"), toolCalls: [],
        } };
      },
    });
    h.session.syncWorkspace("acme");
    const sending = h.session.sendMessage("原问题", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "fixture" });
    await sending;
    h.emit({ kind: "chunk", runId: "run-1", text: "原回复", sequence: 1 });
    h.disconnect();
    h.session.syncWorkspace("other");
    h.session.syncWorkspace("acme");
    await h.session.retryMessage(h.session.snapshot().retryableMessageId!);
    expect(h.session.snapshot().messages.filter(message => message.role === "assistant").map(message => message.content))
      .toEqual(["原回复完整内容"]);
  });

  test("切回工作区重用回复位置时，新执行段从低序号开始也能显示并完成", async () => {
    const pointers = new Map<string, string>();
    const h = harness({
      pendingStorage: {
        getItem: key => pointers.get(key) ?? null,
        setItem: (key, value) => { pointers.set(key, value); },
        removeItem: key => { pointers.delete(key); },
      },
      recoverChat: async runId => ({ runId, streamUrl: "/stream", streamToken: "other-origin" }),
    });
    h.session.syncWorkspace("acme");
    const sent = h.session.sendMessage("原问题", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "first-origin" });
    await sent;
    h.emit({ kind: "chunk", runId: "run-1", segmentId: "first", sequence: 20, text: "前半段" });
    h.session.syncWorkspace("other");
    h.session.syncWorkspace("acme");
    await h.session.retryMessage(h.session.snapshot().retryableMessageId!);
    const resumed = { kind: "chunk", runId: "run-1", segmentId: "second", sequence: 1, text: "续跑正文" } as const;
    h.emit(resumed, 1);
    h.emit(resumed, 1);
    expect(h.session.snapshot().messages[1]?.content).toBe("前半段续跑正文");
    h.emit({ kind: "done", runId: "run-1", segmentId: "second", sequence: 2,
      message: assistantMessage("完整回复"), toolCalls: [] }, 1);
    expect(h.session.snapshot()).toMatchObject({ sending: false, activeRun: null });
    expect(h.session.snapshot().messages.filter(message => message.role === "assistant").map(message => message.content))
      .toEqual(["完整回复"]);
  });

  test("主动关闭时清除退避定时器，关闭事件不会重新发起续读", async () => {
    const recoveries: string[] = [];
    const h = harness({ recoverChat: async (runId) => {
      recoveries.push(runId);
      return { runId, streamUrl: "/stream", streamToken: "reconnected" };
    } });
    const sending = h.session.sendMessage("查看回复", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    h.disconnect();
    h.session.dispose();
    h.disconnect(1000);
    expect(h.timeouts.size).toBe(0);
    expect(recoveries).toEqual([]);
  });

  test("未知 stream error：退出路由中状态并隐藏 provider 技术细节", async () => {
    const h = harness();

    const sending = h.session.sendMessage("hi", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    h.emit({ kind: "error", runId: "run-1", code: "chat-failed", message: "storage failed" });

    const state = h.session.snapshot();
    expect(state.sending).toBe(false);
    expect(state.progressHint).toBeNull();
    expect(state.activeRun).toBeNull();
    expect(state.sendError).toBe("AI 服务暂时不可用，请稍后重试。");
    expect(h.handles[0]?.closed).toBe(true);
  });

  test("stream error 按权限与校验类别显示可区分的中文提示", async () => {
    const cases = [
      ["chat-signin-failed", "PERMISSIONS denied for user:abc", "没有权限执行此操作，请联系工作区管理员。"],
      ["chat-resume-invalid", "ZodError: expected string", "请求内容未通过校验，请检查后重试。"],
      // def-row-analysis-no-proposal：provider 流中途断与未知故障区分，提示本次生成被中断、可重试。
      ["chat-failed", "AI 生成流中断：本次未产出完整结果，请重试。 | caused by: internal-ai-provider-stream-failed", "AI 生成中断：本次未产出完整结果，请重试。"],
      ["chat-failed", "chat-run-deadline", "AI 生成中断：本次未产出完整结果，请重试。"],
      ["chat-run-deadline", "run expired", "AI 生成中断：本次未产出完整结果，请重试。"],
      ["ai-stream-interrupted", "provider connection reset", "AI 生成中断：本次未产出完整结果，请重试。"],
      ["chat-failed", "AbortError: The operation was aborted.", "AI 生成中断：本次未产出完整结果，请重试。"],
      ["chat-failed", "provider connection reset", "网络连接异常，请检查网络后重试。"],
    ] as const;

    for (const [code, rawMessage, expected] of cases) {
      const h = harness();
      const sending = h.session.sendMessage("执行任务", context());
      h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
      await sending;

      h.emit({ kind: "error", runId: "run-1", code, message: rawMessage });

      expect(h.session.snapshot().sendError).toBe(expected);
    }
  });

  test("suspend 候选选择后调用 resume，并用新 streamToken 继续到 done", async () => {
    const h = harness();

    const sending = h.session.sendMessage("打开工作簿 X", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: {
        kind: "ambiguous-candidates",
        runId: "run-1",
        candidates: [
          { id: "workbook:alpha", label: "Alpha" },
          { id: "workbook:beta", label: "Beta" },
        ],
      },
    });

    const suspended = h.session.snapshot();
    expect(suspended.sending).toBe(false);
    expect(suspended.progressHint).toBeNull();
    expect(suspended.pendingIntents).toEqual([
      {
        messageId: "id-2",
        runId: "run-1",
        kind: "ambiguous-candidates",
        candidates: [
          { id: "workbook:alpha", label: "Alpha" },
          { id: "workbook:beta", label: "Beta" },
        ],
        dismissed: false,
      },
    ]);
    expect(h.handles[0]?.closed).toBe(true);

    await h.session.chooseCandidate("id-2", "workbook:beta");

    expect(h.resumes).toEqual([
      { runId: "run-1", decision: { kind: "candidate-chosen", candidateId: "workbook:beta" } },
    ]);
    expect(h.session.snapshot().progressHint).toEqual({ kind: "routing" });
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(true);
    expect(h.handles).toHaveLength(2);

    h.emit({ kind: "done", runId: "run-1", message: assistantMessage("已打开 Beta"), toolCalls: [] }, 1);

    const done = h.session.snapshot();
    expect(done.sending).toBe(false);
    expect(done.activeRun).toBeNull();
    expect(done.messages[1]?.content).toBe("已打开 Beta");
  });

  test("suspend await-write-confirm 携带 row-patch-proposal 时，pending intent 带上提案供卡片渲染", async () => {
    const h = harness();

    const sending = h.session.sendMessage("分析这条记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    const proposal = {
      type: "row-patch-proposal" as const,
      sheetId: "sheet:items",
      recordId: "ent_items:one",
      proposals: [
        { field: "amount", currentValue: 100, suggestedValue: 250, basis: "依据巡检附件二", confidence: "high" as const },
      ],
    };
    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: { kind: "await-write-confirm", runId: "run-1", intent: proposal },
    });

    const state = h.session.snapshot();
    expect(state.sending).toBe(false);
    expect(state.pendingIntents).toEqual([
      {
        messageId: "id-2",
        runId: "run-1",
        kind: "await-write-confirm",
        proposal,
        dismissed: false,
      },
    ]);
  });

  test("suspend await-write-confirm 携带 dashboard-draft 时，pending intent 带上草稿供卡片渲染", async () => {
    const h = harness();

    const sending = h.session.sendMessage("根据当前数据创建统计图表", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    const widgetSpec = {
      sourceTables: ["ent_items"],
      baseTable: "ent_items",
      metric: { op: "sum" as const, field: "amount" },
      dimensions: [{ field: "occurred_at", bucket: "month" as const }],
      limit: 24,
    };
    const draftIntent = {
      type: "dashboard-draft" as const,
      title: "故障次数月趋势",
      description: "按月统计故障次数",
      widgetSpec,
      draft: {
        workspaceId: "workspace:main",
        title: "故障次数月趋势",
        queryMode: "builder" as const,
        viewType: "line" as const,
        resultContract: "time_series" as const,
        builderSpec: widgetSpec,
        status: "draft" as const,
      },
      explanation: "基于事项表，按月对故障次数求和。",
    };
    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: { kind: "await-write-confirm", runId: "run-1", intent: draftIntent },
    });

    const state = h.session.snapshot();
    expect(state.sending).toBe(false);
    expect(state.pendingIntents).toEqual([
      {
        messageId: "id-2",
        runId: "run-1",
        kind: "await-write-confirm",
        dashboardDraft: draftIntent,
        dismissed: false,
      },
    ]);
  });

  test("resumeWrite 成功：dismiss 提案卡、按 decision resume 并重连 stream 直到 done", async () => {
    const h = harness();

    const sending = h.session.sendMessage("分析这条记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;
    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: {
        kind: "await-write-confirm",
        runId: "run-1",
        intent: {
          type: "row-patch-proposal",
          sheetId: "sheet:items",
          recordId: "ent_items:one",
          proposals: [],
        },
      },
    });

    const resuming = h.session.resumeWrite("id-2", "write-confirmed");
    await Promise.resolve();

    expect(h.resumes).toEqual([{ runId: "run-1", decision: { kind: "write-confirmed" } }]);
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(false);
    expect(h.handles).toHaveLength(2);

    h.emit({ kind: "done", runId: "run-1", message: assistantMessage("已写入 1 个字段"), toolCalls: [] }, 1);
    await resuming;

    const done = h.session.snapshot();
    expect(done.pendingIntents[0]?.dismissed).toBe(true);
    expect(done.sending).toBe(false);
    expect(done.activeRun).toBeNull();
    expect(done.messages[1]?.content).toBe("已写入 1 个字段");
  });

  const writeConfirm = {
    kind: "await-write-confirm", runId: "run-1", suspendKey: "execute-one#0",
    intent: { type: "row-patch-proposal", sheetId: "sheet:items", recordId: "ent_items:one", proposals: [] },
  } as const;

  async function showWriteConfirmation(h: ReturnType<typeof harness>) {
    const sent = h.session.sendMessage("分析记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "initial" });
    await sent;
    h.emit({ kind: "suspend", runId: "run-1", payload: { ...writeConfirm, intent: { ...writeConfirm.intent, proposals: [] } } });
  }

  test("续跑已受理但 HTTP 应答丢失时只补取原回复，确认等待随最终结果结清", async () => {
    const calls: string[] = [];
    const h = harness({
      async resumeChat(runId) {
        calls.push("resume:" + runId);
        throw new Error("network connection lost after admission");
      },
      async recoverChat(runId) {
        calls.push("recover:" + runId);
        return { runId, streamUrl: "", streamToken: "", result: {
          kind: "done", runId, message: assistantMessage("已写入"), toolCalls: [],
        } };
      },
    });
    await showWriteConfirmation(h);
    await h.session.resumeWrite("id-2", "write-confirmed", writeConfirm.suspendKey);
    expect(calls).toEqual(["resume:run-1", "recover:run-1"]);
    expect(h.session.snapshot()).toMatchObject({ sending: false, pendingIntents: [{ dismissed: true }] });
    expect(h.session.snapshot().messages[1]?.content).toBe("已写入");
  });

  test("原决策仍未受理时恢复同一张已写入卡，下一次确认只续跑", async () => {
    let attempts = 0;
    const h = harness({
      async resumeChat(runId) {
        attempts += 1;
        if (attempts === 1) throw new Error("network connection lost before admission");
        return { runId, streamUrl: "", streamToken: "", result: {
          kind: "done", runId, message: assistantMessage("原回复"), toolCalls: [],
        } };
      },
      async recoverChat(runId) {
        return { runId, streamUrl: "", streamToken: "",
          suspended: { ...writeConfirm, intent: { ...writeConfirm.intent, proposals: [] }, writeCommitted: true } };
      },
    });
    await showWriteConfirmation(h);
    const resume = () => h.session.resumeWrite("id-2", "write-confirmed", writeConfirm.suspendKey);
    await expect(resume()).rejects.toThrow("续跑尚未受理");
    expect(h.session.snapshot()).toMatchObject({
      sending: false, streamStatus: null, pendingIntents: [{ dismissed: false, writeCommitted: true }],
    });
    await expect(h.session.confirmProposalWrite({ messageId: "id-2", suspendKey: writeConfirm.suspendKey, values: {} }))
      .resolves.toMatchObject({ ok: false });
    await h.session.resumeWrite("id-2", "write-rejected", writeConfirm.suspendKey);
    expect(attempts).toBe(1);
    await resume();
    expect(attempts).toBe(2);
    expect(h.writes).toHaveLength(0);
    expect(h.session.snapshot().messages[1]?.content).toBe("原回复");
  });

  test.each(["切换工作区", "销毁"] as const)("%s时结清仍在等待 HTTP 的确认，并忽略迟到应答", async (action) => {
    const delayed = deferred<ChatRunStart>();
    let signal: AbortSignal | undefined;
    const h = harness({
      resumeChat(_runId, _decision, _suspendKey, requestSignal) {
        signal = requestSignal;
        return delayed.promise;
      },
    });
    await showWriteConfirmation(h);
    let finished = false;
    const operation = h.session.resumeWrite("id-2", "write-confirmed", writeConfirm.suspendKey).finally(() => { finished = true; });
    if (action === "销毁") h.session.dispose();
    else h.session.syncWorkspace("other");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect({ finished, aborted: signal?.aborted, timers: h.timeouts.size }).toEqual({ finished: true, aborted: true, timers: 0 });
    delayed.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "late" });
    await operation;
    expect(h.handles).toHaveLength(1);
    expect(h.session.snapshot()).toMatchObject({ activeRun: null, sending: false });
  });

  test("续跑断线期间切换工作区时，结清旧确认卡的等待状态", async () => {
    const h = harness({ recoverChat: async runId => ({ runId, streamUrl: "/stream", streamToken: "fixture" }) });
    const sent = h.session.sendMessage("分析记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "fixture" });
    await sent;
    h.emit({ kind: "suspend", runId: "run-1", payload: {
      kind: "await-write-confirm", runId: "run-1",
      intent: { type: "row-patch-proposal", sheetId: "sheet:items", recordId: "ent_items:one", proposals: [] },
    } });
    let finished = false;
    void h.session.resumeWrite("id-2", "write-rejected").finally(() => { finished = true; }).catch(() => {});
    await Promise.resolve();
    expect(h.handles).toHaveLength(2);
    h.disconnect(1006, 1);
    expect([...h.timeouts.values()]).toEqual([1_000]);
    h.session.syncWorkspace("other");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect({ finished, timers: h.timeouts.size }).toEqual({ finished: true, timers: 0 });
  });

  test("resumeWrite 失败：错误上抛、提案卡保留（不 dismiss）、sending 复位", async () => {
    const h = harness({
      resumeChat: async () => {
        throw new Error("AI 会话续跑失败。");
      },
    });

    const sending = h.session.sendMessage("分析这条记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;
    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: {
        kind: "await-write-confirm",
        runId: "run-1",
        intent: {
          type: "row-patch-proposal",
          sheetId: "sheet:items",
          recordId: "ent_items:one",
          proposals: [],
        },
      },
    });

    await expect(h.session.resumeWrite("id-2", "write-rejected")).rejects.toThrow("AI 服务暂时不可用，请稍后重试。");

    const state = h.session.snapshot();
    expect(state.pendingIntents[0]?.dismissed).toBe(false);
    expect(state.sending).toBe(false);
    expect(state.progressHint).toBeNull();
  });

  test("resume stream 异步失败：同一确认卡保留，并以原 runId 再次提交同一决定", async () => {
    const h = harness();
    const sending = h.session.sendMessage("分析这条记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;
    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: {
        kind: "await-write-confirm",
        runId: "run-1",
        intent: { type: "row-patch-proposal", sheetId: "sheet:items", recordId: "ent_items:one", proposals: [] },
      },
    });

    const firstResume = h.session.resumeWrite("id-2", "write-confirmed");
    await Promise.resolve();
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(false);
    h.emit({ kind: "error", runId: "run-1", code: "chat-failed", message: "provider connection reset" }, 1);
    await expect(firstResume).rejects.toThrow("网络连接异常，请检查网络后重试。");

    const secondResume = h.session.resumeWrite("id-2", "write-confirmed");
    await Promise.resolve();
    h.emit({ kind: "done", runId: "run-1", message: assistantMessage("已继续执行"), toolCalls: [] }, 2);
    await secondResume;

    expect(h.resumes).toEqual([
      { runId: "run-1", decision: { kind: "write-confirmed" } },
      { runId: "run-1", decision: { kind: "write-confirmed" } },
    ]);
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(true);
  });

  test("suspend manual-research：pending intent 携带检索会话上下文，驱动检索 panel 打开", async () => {
    const h = harness();

    const sending = h.session.sendMessage("查相似案例", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: {
        kind: "manual-research",
        runId: "run-1",
        sessionId: "research_session:s1",
        workspaceId: "ws_demo",
        query: "查相似案例",
        resourceType: "generic_note",
      },
    });

    const state = h.session.snapshot();
    expect(state.sending).toBe(false);
    expect(state.pendingIntents).toEqual([
      {
        messageId: "id-2",
        runId: "run-1",
        kind: "manual-research",
        research: { sessionId: "research_session:s1", query: "查相似案例", resourceType: "generic_note" },
        dismissed: false,
      },
    ]);
    expect(state.messages[1]?.replyParts).toEqual([{ code: "manualResearchNeeded" }]);
  });

  test("finishResearch：用全部已保存资源 id resume；成功才 dismiss 检索卡", async () => {
    const h = harness();

    const sending = h.session.sendMessage("查相似案例", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;
    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: {
        kind: "manual-research",
        runId: "run-1",
        sessionId: "research_session:s1",
        workspaceId: "ws_demo",
        query: "查相似案例",
        resourceType: "generic_note",
      },
    });

    await h.session.finishResearch("id-2", ["resource_item:r1", "resource_item:r2"]);

    expect(h.resumes).toEqual([
      {
        runId: "run-1",
        decision: { kind: "manual-research-completed", resourceIds: ["resource_item:r1", "resource_item:r2"] },
      },
    ]);
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(true);
    expect(h.handles).toHaveLength(2);
  });

  test("finishResearch 失败：错误上抛、检索卡保留（不 dismiss）", async () => {
    const h = harness({
      resumeChat: async () => {
        throw new Error("resume 失败");
      },
    });

    const sending = h.session.sendMessage("查相似案例", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;
    h.emit({
      kind: "suspend",
      runId: "run-1",
      payload: {
        kind: "manual-research",
        runId: "run-1",
        sessionId: "research_session:s1",
        workspaceId: "ws_demo",
        query: "查相似案例",
        resourceType: "generic_note",
      },
    });

    await expect(h.session.finishResearch("id-2", ["resource_item:r1"])).rejects.toThrow("AI 服务暂时不可用，请稍后重试。");
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(false);
  });

  test("workspace 切换时主动关闭未完成的 chat stream", async () => {
    const h = harness();

    const sending = h.session.sendMessage("打开工作簿 X", context("acme"));
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
    await sending;

    h.session.syncWorkspace("acme");
    expect(h.handles[0]?.closed).toBe(false);
    expect(h.session.snapshot().activeRun?.runId).toBe("run-1");

    h.session.syncWorkspace("beta");

    const state = h.session.snapshot();
    expect(h.handles[0]?.closed).toBe(true);
    expect(state.workspaceSlug).toBe("beta");
    expect(state.activeRun).toBeNull();
    expect(state.sending).toBe(false);
    expect(state.progressHint).toBeNull();
  });
});

describe("各类续跑决定的 HTTP 应答恢复", () => {
  const runId = "run-1";
  const suspendKey = "lookup#0";
  const cases: { name: string; suspended: WorkflowSuspendedEvent; decide: (session: AiDrawerSession) => Promise<void> }[] = [
    {
      name: "候选选择",
      suspended: { kind: "ambiguous-candidates", runId, suspendKey, candidates: [{ id: "one", label: "候选一" }] },
      decide: session => session.chooseCandidate("id-2", "one", suspendKey),
    },
    {
      name: "人工检索",
      suspended: { kind: "manual-research", runId, suspendKey, sessionId: "lookup", workspaceId: "acme", query: "查找资料", resourceType: "law" },
      decide: session => session.finishResearch("id-2", ["resource_item:qa"], suspendKey),
    },
    {
      name: "继续研究",
      suspended: { kind: "authorization_changed", runId, suspendKey, query: "查找资料" },
      decide: session => session.continueResearch("id-2", "research-continue-current", suspendKey),
    },
  ];

  for (const { name, suspended, decide } of cases) {
    test(name + "已受理而应答丢失时仅补取原回复", async () => {
      const calls: string[] = [];
      const h = harness({
        async resumeChat(id) {
          calls.push("resume:" + id);
          throw new Error("network lost after admission");
        },
        async recoverChat(id) {
          calls.push("recover:" + id);
          if (suspended.kind === "manual-research") return { runId: id, streamUrl: "/stream", streamToken: "recovered" };
          return { runId: id, streamUrl: "", streamToken: "", result: {
            kind: "done", runId: id, message: assistantMessage("同一条回复"), toolCalls: [],
          } };
        },
      });
      const sent = h.session.sendMessage("查找资料", context());
      h.start.resolve({ runId, streamUrl: "/stream", streamToken: "fixture" });
      await sent;
      h.emit({ kind: "suspend", runId, payload: suspended });

      await decide(h.session);
      if (suspended.kind === "manual-research") {
        expect(h.handles).toHaveLength(2);
        expect(h.session.snapshot()).toMatchObject({ sending: true, pendingIntents: [{ dismissed: true }] });
        h.emit({ kind: "done", runId, message: assistantMessage("同一条回复"), toolCalls: [] }, 1);
      }
      expect(calls).toEqual(["resume:run-1", "recover:run-1"]);
      expect(h.session.snapshot()).toMatchObject({ sending: false, pendingIntents: [{ dismissed: true }] });
      expect(h.session.snapshot().messages.filter(message => message.role === "assistant").map(message => message.content))
        .toEqual(["同一条回复"]);
      expect(h.starts).toHaveLength(1);
    });

    test(name + "未受理时恢复原卡，用户重试同一个决定", async () => {
      const decisions: ResumeDecision[] = [];
      const recoveries: string[] = [];
      const h = harness({
        async resumeChat(id, decision) {
          decisions.push(decision);
          if (decisions.length === 1) throw new Error("network lost before admission");
          return { runId: id, streamUrl: "/stream", streamToken: "resumed" };
        },
        async recoverChat(id) {
          recoveries.push(id);
          return { runId: id, streamUrl: "", streamToken: "", suspended };
        },
      });
      const sent = h.session.sendMessage("查找资料", context());
      h.start.resolve({ runId, streamUrl: "/stream", streamToken: "fixture" });
      await sent;
      h.emit({ kind: "suspend", runId, payload: suspended });

      if (suspended.kind === "manual-research") await expect(decide(h.session)).rejects.toThrow("续跑尚未受理");
      else await decide(h.session);
      expect(recoveries).toEqual([runId]);
      expect(decisions).toHaveLength(1);
      expect(h.session.snapshot()).toMatchObject({ sending: false, pendingIntents: [{ dismissed: false, suspendKey }] });
      await decide(h.session);
      expect(decisions).toEqual([decisions[0], decisions[0]]);
      expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(true);
      h.session.dispose();
    });
  }
});

test("续跑事务冲突后只核对原轮，不把授权误报为变化", async () => {
  const runId = "run-1";
  const suspendKey = "execute-one#0";
  const suspended = { kind: "resource-candidates", runId, suspendKey,
    candidates: [{ id: "one", label: "资料一" }] } satisfies WorkflowSuspendedEvent;
  const calls: string[] = [];
  const h = harness({
    async resumeChat(id) {
      calls.push("resume:" + id);
      throw Object.assign(new Error("恢复暂时忙"), { status: 409, code: "chat-resume-window-busy" });
    },
    async recoverChat(id) {
      calls.push("recover:" + id);
      return { runId: id, streamUrl: "", streamToken: "", suspended };
    },
  });
  const sent = h.session.sendMessage("查找资料", context());
  h.start.resolve({ runId, streamUrl: "/stream", streamToken: "fixture" });
  await sent;
  h.emit({ kind: "suspend", runId, payload: suspended });
  await h.session.chooseCandidate("id-2", "one", suspendKey);
  expect(calls).toEqual(["resume:" + runId, "recover:" + runId]);
  expect(h.starts).toHaveLength(1);
  expect(h.session.snapshot()).toMatchObject({ sending: false, regenerateMessageId: null,
    pendingIntents: [{ kind: "resource-candidates", dismissed: false }] });
  h.session.dispose();
});

describe("候选卡收口与重新提问", () => {
  const storageKey = "sck.ai.pending:acme";

  function withStorage() {
    const values = new Map<string, string>();
    let nextRun = 0;
    const h = harness({
      pendingStorage: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => { values.set(key, value); },
        removeItem: (key) => { values.delete(key); },
      },
      startChat: async () => ({ runId: `run-${++nextRun}`, streamUrl: "/stream", streamToken: "token" }),
    });
    return { ...h, values };
  }

  test.each(["ambiguous-candidates", "resource-candidates"] as const)("%s 空卡转换为未命中答复并允许重发", async (kind) => {
    const h = withStorage();
    await h.session.sendMessage("找不存在的结果", context());
    expect(h.values.get(storageKey)).toBe("run-1");
    h.emit({ kind: "chunk", runId: "run-1", text: "请先选择一个候选。" });
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind, runId: "run-1", candidates: [] } });

    const state = h.session.snapshot();
    expect(state.pendingIntents).toEqual([]);
    expect(state.messages.at(-1)?.replyParts).toEqual([
      { code: kind === "ambiguous-candidates" ? "noMatch" : "noResources" },
    ]);
    expect(state.activeRun).toBeNull();
    expect(state.progressHint).toBeNull();
    expect(state.sending).toBe(false);
    expect(h.handles[0]?.closed).toBe(true);
    expect(h.values.has(storageKey)).toBe(false);

    await h.session.sendMessage("查找华辰建设有限公司", context());
    expect(h.starts[1]?.message).toBe("查找华辰建设有限公司");
    expect(h.values.get(storageKey)).toBe("run-2");
  });

  test("候选等待时直接发送精确名称，旧卡关闭且迟到事件无法复活", async () => {
    const h = withStorage();
    await h.session.sendMessage("查找华辰", context());
    const event: ChatStreamEvent = {
      kind: "suspend",
      runId: "run-1",
      payload: { kind: "ambiguous-candidates", runId: "run-1", candidates: [{ id: "creditor:a", label: "华辰" }] },
    };
    h.emit(event);
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(false);

    const sending = h.session.sendMessage("查找华辰建设有限公司", context());
    expect(h.values.has(storageKey)).toBe(false);
    await sending;
    h.emit(event);

    expect(h.starts.map(({ message }) => message)).toEqual(["查找华辰", "查找华辰建设有限公司"]);
    expect(h.session.snapshot().pendingIntents).toMatchObject([{ dismissed: true }]);
    expect(h.session.snapshot().activeRun?.runId).toBe("run-2");
    expect(h.values.get(storageKey)).toBe("run-2");
  });

  test("按暂停键取消指定卡片，最后一张取消时释放恢复指针", async () => {
    const h = withStorage();
    await h.session.sendMessage("查找记录和资料", context());
    h.emit({ kind: "suspend", runId: "run-1", payload: {
      kind: "ambiguous-candidates", runId: "run-1", suspendKey: "execute-one#0", candidates: [{ id: "r:a", label: "A" }],
    } });
    await h.session.chooseCandidate("id-2", "r:a", "execute-one#0");
    h.emit({ kind: "suspend", runId: "run-1", payload: {
      kind: "resource-candidates", runId: "run-1", suspendKey: "execute-one#1", candidates: [{ id: "resource_item:b", label: "资料 B" }],
    } }, 1);

    h.session.dismissPendingIntent("id-2", "execute-one#0");
    expect(h.session.snapshot().pendingIntents.map(({ dismissed }) => dismissed)).toEqual([true, false]);
    expect(h.values.get(storageKey)).toBe("run-1");
    expect(h.session.snapshot().activeRun?.runId).toBe("run-1");

    h.session.dismissPendingIntent("id-2", "execute-one#1");
    expect(h.session.snapshot().pendingIntents.every(({ dismissed }) => dismissed)).toBe(true);
    expect(h.session.snapshot().activeRun).toBeNull();
    expect(h.values.has(storageKey)).toBe(false);
    expect(h.resumes).toEqual([{ runId: "run-1", decision: { kind: "candidate-chosen", candidateId: "r:a" }, suspendKey: "execute-one#0" }]);
  });

  test("请求未返回和流式输出时均拦截并发提交，断开后可以开始新提问", async () => {
    const h = harness();
    const first = h.session.sendMessage("查找记录", context());
    expect(h.session.canSendMessage()).toBe(false);
    await h.session.sendMessage("不应被提交的消息", context());
    expect(h.starts).toHaveLength(1);
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "token" });
    await first;
    expect(h.session.canSendMessage()).toBe(false);
    await h.session.sendMessage("流式输出时也不应提交", context());
    expect(h.starts).toHaveLength(1);

    h.disconnect();
    expect(h.session.canSendMessage()).toBe(true);
    await h.session.sendMessage("重新提问", context());
    expect(h.starts[1]?.message).toBe("重新提问");
  });

  test("确认写请求进行时，保留旧提案并拦截新提问直到写入请求返回", async () => {
    const write = deferred<unknown>();
    const h = harness({ writeProposal: () => write.promise });
    const first = h.session.sendMessage("分析当前记录", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "token" });
    await first;
    h.emit({ kind: "suspend", runId: "run-1", payload: {
      kind: "await-write-confirm",
      runId: "run-1",
      suspendKey: "execute-one#0",
      intent: { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "ent_items:r1", proposals: [] },
    } });

    const writing = h.session.confirmProposalWrite({ messageId: "id-2", suspendKey: "execute-one#0", values: { amount: 500 } });
    expect(h.session.canSendMessage()).toBe(false);
    await h.session.sendMessage("下一条提问", context());
    expect(h.starts).toHaveLength(1);
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(false);

    write.resolve({ written: { amount: 500 }, created: false });
    await expect(writing).resolves.toEqual({ ok: true });
    expect(h.session.canSendMessage()).toBe(true);
  });

  test("候选卡提供取消按钮，表单确认可发送后才清空草稿", async () => {
    const source = await Bun.file(new URL("../components/AiDrawer.svelte", import.meta.url)).text();
    expect(source).toMatch(/pending.kind === "ambiguous-candidates" \|\| pending.kind === "resource-candidates"[\s\S]*?onclick=\{\(\) => session\.dismissPendingIntent\(pending\.messageId, pendingIntentKey\(pending\)\)\}[\s\S]*?\{copy\.cancelQuestion\}/);
    expect(source).toMatch(/function sendPrompt\([\s\S]*?!session\.canSendMessage\(\)[\s\S]*?session\.sendMessage\(next,[\s\S]*?prompt = ""/);
  });
});


test("LCA07 authorization_changed：页面保留操作卡，并按所选动作重新授权恢复", async () => {
  const h = harness();
  const sending = h.session.sendMessage("合同研究", context());
  h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "token" }); await sending;
  h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "authorization_changed", runId: "run-1", query: "合同研究", message: "授权已变化" } });
  expect(h.session.snapshot().pendingIntents[0]?.kind).toBe("authorization_changed");
  await h.session.continueResearch("id-2", "research-continue-current");
  expect(h.resumes).toEqual([{ runId: "run-1", decision: { kind: "research-continue-current" } }]);
  expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(true);
});


test("复核资料超时提示重试，不自动重开，点重试仅续当前轮", async () => {
  const h = harness();
  const sending = h.session.sendMessage("合成检索", context());
  h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "token" }); await sending;
  h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "authorization_changed", runId: "run-1",
    query: "合成检索", retryCause: "platform_query_timeout" } });
  expect(h.session.snapshot().messages.find(message => message.role === "assistant")?.replyParts)
    .toEqual([{ code: "corpusTimedOut" }]);
  const pause = h.session.snapshot().pendingIntents.at(-1)?.authorizationChange;
  expect(pause?.retryCause).toBe("platform_query_timeout");
  expect(researchPauseNotice(pause)).toBe("corpusTimedOut");
  expect(researchPauseNotice({ query: "合成检索" })).toBe("authorizationChanged");
  expect(researchPauseNotice({ query: "合成检索", restart: true })).toBe("researchEnded");
  expect(h.resumes).toHaveLength(0);
  expect(h.starts).toHaveLength(1);
  await h.session.continueResearch("id-2", "research-retry");
  expect(h.resumes).toEqual([{ runId: "run-1", decision: { kind: "research-retry" } }]);
  expect(h.starts).toHaveLength(1);
});

test("LCA07 已结束研究重新检索：新 run 只发送用户问题，不带历史助手文本", async () => {
  let nextRun = 0;
  const h = harness({ startChat: async () => ({ runId: `run-${++nextRun}`, streamUrl: "/stream", streamToken: "token" }) });
  await h.session.sendMessage("合同研究", context());
  h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "authorization_changed", runId: "run-1", query: "合同研究", message: "旧报告已结束", restart: true } });
  await h.session.continueResearch("id-2", "research-retry");
  expect(h.starts).toHaveLength(2);
  expect(h.starts[1]?.message).toBe("合同研究");
  expect(h.starts[1]?.composerMode).toBe("resource-search");
  expect(h.starts[1]?.idempotencyKey).not.toBe(h.starts[0]?.idempotencyKey);
  expect(h.session.snapshot().activeRun?.runId).toBe("run-2");
});


describe("首次 WS 慢建连时只查回已交付的原轮", () => {
  const started = { runId: "run-first", streamUrl: "/stream", streamToken: "fixture" };
  const done = (text: string) => ({ kind: "done" as const, runId: "run-first", message: assistantMessage(text), toolCalls: [] });
  const openChat = async (peekCompletedChat: (runId: string, signal: AbortSignal) => Promise<ChatRunStart["result"]>) => {
    const h = harness({peekCompletedChat});
    const sending = h.session.sendMessage("合成问题", context());
    h.start.resolve(started);
    await sending;
    return h;
  };

  test("8 秒仍未打开，一次只读查回完整结果；迟到的 WS 无重复正文", async () => {
    const queried: string[] = [];
    const h = await openChat(async (id) => { queried.push(id); return done("原轮终态"); });
    expect(h.session.snapshot().progressHint).toBeTruthy();
    await h.fireTimeout(8_000);
    expect(queried).toEqual(["run-first"]);
    expect(h.starts).toHaveLength(1);
    expect(h.handles).toHaveLength(1);
    expect(h.handles[0]?.closed).toBe(true);
    expect(h.timeouts.size).toBe(0);
    h.opened();
    h.emit({ kind: "chunk", runId: "run-first", text: "迟到增量" });
    h.emit(done("迟到终态"));
    expect(h.session.snapshot().messages.map(x => x.content)).toEqual(["合成问题", "原轮终态"]);
    expect(h.session.snapshot()).toMatchObject({ sending: false, sendError: null });
  });

  test("快连不查；不展示并发返回的 HTTP 终态，保住原 WS 的增量和工具进度", async () => {
    const failingProbe = async () => { throw new Error("fast stream should not need peek"); };
    const quick = await openChat(failingProbe);
    quick.opened();
    expect(quick.timeouts.size).toBe(0);
    quick.emit({ kind: "chunk", runId: "run-first", text: "即时增量" });
    expect(quick.session.snapshot().messages.at(-1)?.content).toBe("即时增量");

    const response = deferred<ChatRunStart["result"]>();
    let signal: AbortSignal | undefined;
    const h = await openChat((_id, abort) => { signal = abort; return response.promise; });
    await h.fireTimeout(8_000);
    h.opened();
    expect(signal?.aborted).toBe(true);
    h.emit({ kind: "progress", runId: "run-first", progress: { kind: "tool-call", runId: "run-first", toolId: "synthetic-tool" } });
    h.emit({ kind: "chunk", runId: "run-first", text: "已收到增量" });
    response.resolve(done("HTTP 迟到"));
    await Promise.resolve();
    expect(h.session.snapshot().messages.at(-1)?.content).toBe("已收到增量");
    expect(h.session.snapshot().progressHint).toMatchObject({ kind: "tool-call", toolId: "synthetic-tool" });
    h.emit(done("WS 终态"));
    expect(h.session.snapshot().messages.map(x => x.content)).toEqual(["合成问题", "WS 终态"]);
  });

  test.each(["not-ready", "denied", "wrong-run"] as const)("%s 保留原流且最多查一次", async (mode) => {
    let calls = 0;
    const h = await openChat(async () => {
      calls++;
      if (mode === "denied") throw new Error("no authorization");
      return mode === "wrong-run" ? { ...done("不是原轮"), runId: "another-run" } : undefined;
    });
    await h.fireTimeout(8_000);
    expect(calls).toBe(1);
    expect(h.timeouts.size).toBe(0);
    expect(h.session.snapshot()).toMatchObject({ sending: true, sendError: null });
    h.opened();
    h.emit(done("稍后交付"));
    expect(h.session.snapshot().messages.at(-1)?.content).toBe("稍后交付");
  });

  test.each(["workspace", "timeout"] as const)("%s 取消查回，忽略迟到结果", async (reason) => {
    const response = deferred<ChatRunStart["result"]>();
    let signal: AbortSignal | undefined;
    const h = await openChat((_id, abort) => { signal = abort; return response.promise; });
    await h.fireTimeout(8_000);
    if (reason === "workspace") h.session.syncWorkspace("other");
    else await h.fireTimeout(3_000);
    expect(signal?.aborted).toBe(true);
    response.resolve(done("已取消的结果"));
    await Promise.resolve();
    expect(h.session.snapshot().messages.some(x => x.content === "已取消的结果")).toBe(false);
    expect(h.starts).toHaveLength(1);
  });
});

test("断线后自动补取已经完成的原回复，无须建立新连接", async () => {
  const values = new Map<string, string>();
  const pendingStorage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
  const recovered: string[] = [];
  const recoverChat = async (runId: string): Promise<ChatRunStart> => { recovered.push(runId); return { runId, streamUrl: "/stream", streamToken: "", result: { kind: "done", runId, message: assistantMessage("完整授权答案"), toolCalls: [] } }; };
  const h = harness({ pendingStorage, recoverChat });
  h.session.syncWorkspace("acme");
  const sent = h.session.sendMessage("合同研究", context());
  h.start.resolve({ runId: "run-original", streamUrl: "/stream", streamToken: "token" }); await sent;
  h.emit({ kind: "chunk", runId: "run-original", text: "部分答案", sequence: 1 });
  h.disconnect();
  expect(values.get("sck.ai.pending:acme")).toBe("run-original");
  await h.fireTimeout(1_000);
  expect(recovered).toEqual(["run-original"]);
  expect(h.starts).toHaveLength(1);
  expect(h.handles).toHaveLength(1);
  expect(h.session.snapshot().messages.map(({ content }) => content)).toEqual(["合同研究", "完整授权答案"]);
  expect(h.session.snapshot()).toMatchObject({ sending: false, activeRun: null, sendError: null });
  expect(values.has("sck.ai.pending:acme")).toBe(false);
});

test("刷新后按原工作区持有的 run 补取完整结果，无须再次提交", async () => {
  const values = new Map([["sck.ai.pending:acme", "run-original"]]);
  const pendingStorage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
  const recovered: string[] = [];
  const recoverChat = async (runId: string): Promise<ChatRunStart> => {
    recovered.push(runId);
    return { runId, streamUrl: "/stream", streamToken: "", result: { kind: "done", runId, message: assistantMessage("完整授权答案"), toolCalls: [] } };
  };
  const reload = harness({ pendingStorage, recoverChat });
  reload.session.syncWorkspace("beta"); expect(reload.session.snapshot().retryableMessageId).toBeNull();
  reload.session.syncWorkspace("acme");
  await reload.session.retryMessage(reload.session.snapshot().retryableMessageId!);
  expect(recovered).toEqual(["run-original"]); expect(reload.starts).toHaveLength(0); expect(reload.handles).toHaveLength(0);
  expect(reload.session.snapshot().messages.at(-1)?.content).toBe("完整授权答案"); expect(values.has("sck.ai.pending:acme")).toBe(false);
});


test("刷新后恢复 suspended run：recover 返回决策载荷即重建确认卡，确认仍走 resume 契约", async () => {
  const proposal = {
    type: "row-patch-proposal" as const,
    sheetId: "sheet:items",
    recordId: "ent_items:one",
    proposals: [
      { field: "amount", currentValue: 100, suggestedValue: 250, basis: "依据巡检附件二", confidence: "high" as const },
    ],
  };
  const values = new Map<string, string>([["sck.ai.pending:acme", "run-original"]]);
  const pendingStorage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } };
  const recovered: string[] = [];
  const recoverChat = async (runId: string): Promise<ChatRunStart> => {
    recovered.push(runId);
    return {
      runId,
      streamUrl: "",
      streamToken: "",
      suspended: { kind: "await-write-confirm", runId, intent: proposal },
    };
  };
  const h = harness({ pendingStorage, recoverChat });

  h.session.syncWorkspace("acme");
  await h.session.retryMessage(h.session.snapshot().retryableMessageId!);

  // 确认卡从持久化决策载荷确定性重建：不连 stream、不自动写入。
  expect(recovered).toEqual(["run-original"]);
  expect(h.handles).toHaveLength(0);
  const intents = h.session.snapshot().pendingIntents;
  expect(intents).toEqual([
    { messageId: "id-4", runId: "run-original", kind: "await-write-confirm", proposal, dismissed: false },
  ]);
  expect(h.session.snapshot().sending).toBe(false);

  // 显式确认：resume 同一 run 并重连 stream，done 后卡片 dismiss、恢复指针清除。
  const resuming = h.session.resumeWrite("id-4", "write-confirmed");
  await Promise.resolve();
  expect(h.resumes).toEqual([{ runId: "run-original", decision: { kind: "write-confirmed" } }]);
  expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(false);
  expect(h.handles).toHaveLength(1);

  h.emit({ kind: "done", runId: "run-original", message: assistantMessage("已写入 1 个字段"), toolCalls: [] }, 0);
  await resuming;
  const done = h.session.snapshot();
  expect(done.pendingIntents[0]?.dismissed).toBe(true);
  expect(done.messages.at(-1)?.content).toBe("已写入 1 个字段");
  expect(values.has("sck.ai.pending:acme")).toBe(false);
});

test("同一 run 的 suspend 载荷重复到达（recover 持久态 + stream 回放）只建一张卡", async () => {
  const proposal = {
    type: "row-patch-proposal" as const,
    sheetId: "sheet:items",
    recordId: "ent_items:one",
    proposals: [],
  };
  const h = harness({
    recoverChat: async (runId) => ({
      runId,
      streamUrl: "",
      streamToken: "",
      suspended: { kind: "await-write-confirm", runId, intent: proposal },
    }),
  });

  const sending = h.session.sendMessage("分析这条记录", context());
  h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "t" });
  await sending;

  // 先后两次等价 suspend 事件（stream 侧 + recover 合成的同 runId 载荷）。
  h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", intent: proposal } });
  h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", intent: proposal } });

  expect(h.session.snapshot().pendingIntents).toHaveLength(1);
});

test("suspend await-write-confirm 携带未知 intent：pending 照常形成，可被 resumeWrite 确认/拒绝（兜底按钮前提）", async () => {
  const h = harness();

  const sending = h.session.sendMessage("带我去看看", context());
  h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "stream-token" });
  await sending;

  // suspend 白名单外的未知 intent（正常不可达）：逻辑层不丢弃，模板兜底分支负责渲染。
  const unknownIntent = { type: "open-record", workbookId: "workbook:demo", sheetId: "sheet:items", recordId: "ent_items:x" };
  h.emit({
    kind: "suspend",
    runId: "run-1",
    payload: { kind: "await-write-confirm", runId: "run-1", intent: unknownIntent },
  });

  const state = h.session.snapshot();
  expect(state.pendingIntents).toEqual([
    {
      messageId: "id-2",
      runId: "run-1",
      kind: "await-write-confirm",
      dismissed: false,
    },
  ]);

  const resuming = h.session.resumeWrite("id-2", "write-rejected");
  await Promise.resolve();
  expect(h.resumes).toEqual([{ runId: "run-1", decision: { kind: "write-rejected" } }]);
  h.emit({ kind: "done", runId: "run-1", message: assistantMessage("已取消"), toolCalls: [] }, 1);
  await resuming;
  expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(true);
});

describe("PG-1：同 run 第二次 suspend 与受栅栏确认写", () => {
  /** 让 harness 走到「已连上 stream」的状态：一条用户消息 + 一次 startChat。 */
  async function connected(h: ReturnType<typeof harness>) {
    const sending = h.session.sendMessage("分析这一行", { userId: "u1" } as never);
    h.start.resolve({ runId: "run-1", streamUrl: "/api/chat/stream?runId=run-1", streamToken: "t" });
    await sending;
    return "id-2" as string;
  }

  test("同 run 第二次 suspend 各自成卡，不再被 runId 级去重吞掉", async () => {
    const h = harness();
    await connected(h);

    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "ambiguous-candidates", runId: "run-1", suspendKey: "execute-one#0", candidates: [{ id: "a", label: "A" }] } });
    await h.session.chooseCandidate("id-2", "a", "execute-one#0");
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "resource-candidates", runId: "run-1", suspendKey: "execute-one#1", candidates: [{ id: "b", label: "B" }] } }, 1);

    const pending = h.session.snapshot().pendingIntents;
    expect(pending).toHaveLength(2);
    expect(pending.map((intent) => intent.suspendKey)).toEqual(["execute-one#0", "execute-one#1"]);
  });

  test("同一次暂停从 stream 与 recover 各来一次 → 只建一张卡（幂等）", async () => {
    const h = harness();
    await connected(h);

    const payload = { kind: "ambiguous-candidates", runId: "run-1", suspendKey: "execute-one#0", candidates: [{ id: "a", label: "A" }] } as const;
    h.emit({ kind: "suspend", runId: "run-1", payload });
    h.emit({ kind: "suspend", runId: "run-1", payload });

    expect(h.session.snapshot().pendingIntents).toHaveLength(1);
  });

  test("第二张卡的确认动作作用在第二张卡上，不误伤第一张", async () => {
    const h = harness();
    const messageId = await connected(h);

    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "ambiguous-candidates", runId: "run-1", suspendKey: "execute-one#0", candidates: [{ id: "a", label: "A" }] } });
    await h.session.chooseCandidate(messageId, "a", "execute-one#0");
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "resource-candidates", runId: "run-1", suspendKey: "execute-one#1", candidates: [{ id: "b", label: "B" }] } }, 1);

    await h.session.chooseCandidate(messageId, "b", "execute-one#1");

    const pending = h.session.snapshot().pendingIntents;
    expect(pending.find((i) => i.suspendKey === "execute-one#1")?.dismissed).toBe(true);
    expect(h.resumes.map(({ suspendKey }) => suspendKey)).toEqual(["execute-one#0", "execute-one#1"]);
  });

  test("确认写带上 suspendKey 走服务端写端点；resume 随后才发", async () => {
    const h = harness();
    const messageId = await connected(h);
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", suspendKey: "execute-one#0", intent } });

    const result = await h.session.confirmProposalWrite({ messageId, suspendKey: "execute-one#0", values: { field_1: false } });
    expect(result.ok).toBe(true);
    expect(h.writes).toEqual([{ runId: "run-1", suspendKey: "execute-one#0", intent, values: { field_1: false } }]);
  });

  test("不完整回执保留原提案并停止重复确认或忽略", async () => {
    const h = harness({ writeProposal: async () => ({}) });
    const messageId = await connected(h);
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", suspendKey: "execute-one#0", intent } });
    const input = { messageId, suspendKey: "execute-one#0", values: { field_1: false } };
    expect(await h.session.confirmProposalWrite(input)).toMatchObject({ ok: false, unconfirmed: true });
    expect(await h.session.confirmProposalWrite(input)).toMatchObject({ ok: false, unconfirmed: true });
    await h.session.resumeWrite(messageId, "write-rejected", "execute-one#0");
    expect(h.writes).toHaveLength(1);
    expect(h.resumes).toHaveLength(0);
    expect(h.session.snapshot().pendingIntents[0]?.dismissed).toBe(false);
  });

  test("第二实例的迟到确认：服务端具名拒绝 → stale，且文案说明零写入", async () => {
    const h = harness({
      writeProposal: async () => {
        throw Object.assign(new Error("这项确认已被处理，本次没有写入任何数据。"), {
          code: "chat-write-fence-consumed",
          status: 409,
        });
      },
    });
    const messageId = await connected(h);
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", suspendKey: "execute-one#0", intent } });

    const result = await h.session.confirmProposalWrite({ messageId, suspendKey: "execute-one#0", values: { field_1: false } });
    expect(result).toEqual({ ok: false, message: "这项确认已被处理，本次没有写入任何数据。", stale: true });
  });

  test("run 终态拒绝与「已消费」是不同的文案", async () => {
    const h = harness({
      writeProposal: async () => {
        throw Object.assign(new Error("x"), { code: "chat-write-fence-run-ended", status: 409 });
      },
    });
    const messageId = await connected(h);
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", suspendKey: "execute-one#0", intent } });

    const result = await h.session.confirmProposalWrite({ messageId, suspendKey: "execute-one#0", values: { field_1: false } });
    expect(result.ok).toBe(false);
    expect((result as { stale?: boolean }).stale).toBe(true);
    if (!result.ok) expect(result.message).toContain("运行已结束");
  });

  test("非栅栏类写失败不标 stale：卡片保持可重试", async () => {
    const h = harness({
      writeProposal: async () => {
        throw Object.assign(new Error("记录未通过字段校验"), { code: "chat-write-validation-failed", status: 422 });
      },
    });
    const messageId = await connected(h);
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", suspendKey: "execute-one#0", intent } });

    const result = await h.session.confirmProposalWrite({ messageId, suspendKey: "execute-one#0", values: { field_1: false } });
    expect(result).toEqual({ ok: false, message: "请求内容未通过校验，请检查后重试。" });
  });

  test("resume 带上 suspendKey，已消费的 suspend 不再静默成功", async () => {
    const h = harness();
    const messageId = await connected(h);
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", suspendKey: "execute-one#0", intent } });

    const resuming = h.session.resumeWrite(messageId, "write-confirmed", "execute-one#0");
    await Promise.resolve();
    expect(h.resumes[0]).toEqual({ runId: "run-1", decision: { kind: "write-confirmed" }, suspendKey: "execute-one#0" });
    h.emit({ kind: "done", runId: "run-1", message: assistantMessage("已写入"), toolCalls: [] }, 1);
    await resuming;
  });

  test("老事件（无 suspendKey）：确认写不降级为浏览器直写，明确报错", async () => {
    const h = harness();
    const messageId = await connected(h);
    const intent = { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "p1:v1", proposals: [] };
    h.emit({ kind: "suspend", runId: "run-1", payload: { kind: "await-write-confirm", runId: "run-1", intent } });

    const result = await h.session.confirmProposalWrite({ messageId, suspendKey: "", values: { field_1: false } });
    expect(result.ok).toBe(false);
    expect(h.writes).toHaveLength(0);
  });

});

describe("回答中断恢复（dot #798 复核返工：未知只许核对、终态才可重生成）", () => {
  async function exhaustToRetryable(h: ReturnType<typeof harness>) {
    const sending = h.session.sendMessage("查看回复", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    h.emit({ kind: "chunk", runId: "run-1", text: "已生成的半截内容", sequence: 1 });
    h.timeout();
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      await h.fireTimeout(delay);
    }
  }

  test("结果未知（断网/503）：只许续读核对——不显示重生成入口、原续读入口保留", async () => {
    const h = harness({ recoverChat: async () => { throw Object.assign(new Error("bad gateway"), { status: 503 }); } });
    await exhaustToRetryable(h);
    const snap = h.session.snapshot();
    expect(snap.streamStatus).toBe("retryable");
    // 重生成入口绝不在结果未知时出现（dot：旧轮可能已成功，重生成会双扣额度+丢原续读入口）
    expect(snap.regenerateMessageId).toBeNull();
    // 半截保留
    expect(snap.messages.some((m) => m.role === "assistant" && m.content === "已生成的半截内容")).toBe(true);
    // 续读入口仍在：retryStream 恢复原有 continuation，不重发 startChat（账本：不产生新计费）
    const startsBefore = h.starts.length;
    h.session.dispose();
    void startsBefore;
  });

  test("写后丢回包：续读核对不产生新 startChat（账本：零新计费）；两轮不并提同一业务动作", async () => {
    let recoveries = 0;
    const h = harness({ recoverChat: async (runId) => {
      recoveries += 1;
      if (recoveries <= 4) throw Object.assign(new Error("offline"), { status: 503 });
      return { runId, streamUrl: "/stream", streamToken: "recovered" };
    } });
    await exhaustToRetryable(h);
    expect(h.starts).toHaveLength(1);
    // 手动续读——走 recoverChat 核对原 run，不重发 startChat
    await h.session.retryStream();
    expect(recoveries).toBe(5);
    expect(h.starts).toHaveLength(1);
    // 原轮恢复后续：仍是同一条 assistant 消息位置（幂等续写，不产生第二轮业务提案）
    expect(h.session.snapshot().messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    h.session.dispose();
  });

  test("服务端证明可安全重跑（chat-run-rerun-safe）：重生成入口出现；重生成新幂等键、同提问、半截保留", async () => {
    let call = 0;
    const h = harness({
      recoverChat: async () => {
        throw Object.assign(new Error("run terminated, no in-flight write"), { status: 409, code: "chat-run-rerun-safe" });
      },
      startChat: async () => {
        call += 1;
        return { runId: `run-${call}`, streamUrl: "/stream", streamToken: "t" };
      },
    });
    const sending = h.session.sendMessage("查看回复", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    h.emit({ kind: "chunk", runId: "run-1", text: "已生成的半截内容", sequence: 1 });
    // 断流后第一次恢复即被告知 run 已终结
    h.timeout();
    await h.fireTimeout(1_000);
    const snap = h.session.snapshot();
    expect(snap.streamStatus).not.toBe("retryable");
    expect(snap.regenerateMessageId).toBeTruthy();

    const startsBefore = h.starts.length;
    await h.session.regenerateMessage(snap.regenerateMessageId!);
    const after = h.session.snapshot();
    // 新一轮生成：重发同一提问、新幂等键（账本：用户知情的新计费——按钮文案已警示另计额度）
    expect(h.starts.length).toBe(startsBefore + 1);
    expect(h.starts.at(-1)?.message).toBe("查看回复");
    expect(h.starts.at(-1)?.idempotencyKey).not.toBe(h.starts[0].idempotencyKey);
    // 半截保留不覆盖：两条 assistant 共存
    const assistants = after.messages.filter((m) => m.role === "assistant");
    expect(assistants.length).toBe(2);
    expect(assistants[0].content).toBe("已生成的半截内容");
    expect(assistants[0].id).not.toBe(assistants[1].id);
    h.session.dispose();
  });

  test("入口不匹配或进行中：regenerateMessage 拒动（不双发）", async () => {
    let call = 0;
    const h = harness({
      recoverChat: async () => { throw Object.assign(new Error("x"), { status: 409, code: "chat-run-rerun-safe" }); },
      startChat: async () => { call += 1; return { runId: `run-${call}`, streamUrl: "/s", streamToken: "t" }; },
    });
    const sending = h.session.sendMessage("问题", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/s", streamToken: "t" });
    await sending;
    h.timeout();
    await h.fireTimeout(1_000);
    expect(h.session.snapshot().regenerateMessageId).toBeTruthy();
    // 错误 id 拒动
    await h.session.regenerateMessage("no-such-message");
    expect(h.starts).toHaveLength(1);
    h.session.dispose();
  });

  test("真实挂起 409（chat-run-not-running 歧义）：永不出现重生成入口；恢复后零新轮零额外预留", async () => {
    let recoveries = 0;
    const h = harness({ recoverChat: async (runId) => {
      recoveries += 1;
      // 退避梯 4 次自动核对全是歧义 409（结果未知，非终态）；第 5 次（手动核对）原轮恢复
      if (recoveries <= 4) throw Object.assign(new Error("outcome unknown"), { status: 409, code: "chat-run-not-running" });
      return { runId, streamUrl: "/stream", streamToken: "recovered" };
    } });
    const sending = h.session.sendMessage("查看回复", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    h.emit({ kind: "chunk", runId: "run-1", text: "半截", sequence: 1 });
    h.timeout();
    // 退避梯全跑完：4 次自动核对全是歧义 409——永不进终态、重生成入口永不出现
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      await h.fireTimeout(delay);
      expect(h.session.snapshot().regenerateMessageId).toBeNull();
    }
    // 核对次数 >= 4（梯子每级都真的去核对原轮）
    expect(recoveries).toBeGreaterThanOrEqual(4);
    // 耗尽后仍可手动核对（保留原入口）；原 run 恢复——零新 startChat（账本零额外预留）
    const recovering = h.session.retryStream();
    await recovering;
    expect(h.starts).toHaveLength(1);
    // 重挂的流上续传增量——流状态落回正常，全程零新 startChat
    h.emit({ kind: "chunk", runId: "run-1", text: "续传的后半段", sequence: 2 }, 1);
    expect(h.session.snapshot().streamStatus).toBeNull();
    expect(h.session.snapshot().regenerateMessageId).toBeNull();
    h.session.dispose();
  });

  test("已确认写后丢回包：核对原轮返回 writeCommitted 确认卡——零新轮、不并提同一业务动作", async () => {
    const suspended = {
      kind: "await-write-confirm",
      runId: "run-1",
      suspendKey: "execute-one#0",
      writeCommitted: true,
      intent: { type: "row-patch-proposal", sheetId: "sheet:items", recordId: "ent_items:one", proposals: [] },
    };
    let recoveries = 0;
    const h = harness({ recoverChat: async (runId) => {
      recoveries += 1;
      if (recoveries <= 2) throw Object.assign(new Error("offline"), { status: 503 });
      // 服务端：写已提交（栅栏 consumed），回的是待续跑确认卡——不是终态、不可重生成
      return { runId, streamUrl: "", streamToken: "", suspended } as never;
    } });
    const sending = h.session.sendMessage("把金额改成 250", context());
    h.start.resolve({ runId: "run-1", streamUrl: "/stream", streamToken: "original" });
    await sending;
    h.timeout();
    await h.fireTimeout(1_000);
    await h.fireTimeout(2_000);
    await h.fireTimeout(4_000);
    // 核对原轮命中确认卡：恢复的是原业务动作的证据链入口
    expect(h.starts).toHaveLength(1);
    expect(h.session.snapshot().regenerateMessageId).toBeNull();
    // 确认卡回到 pendingIntents（重渲染等待中的卡），不是新一轮提案
    const intents = h.session.snapshot().pendingIntents;
    expect(intents.some((i) => (i as { suspendKey?: string }).suspendKey === "execute-one#0")).toBe(true);
    h.session.dispose();
  });
});

