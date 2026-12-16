import { chatLatency } from "./chat-latency";
/**
 * 生产 AiChatService 装配（D1 簇收口）。
 *
 * 把 D1-04 的 `/api/chat` 注入点接到真 Mastra router workflow：
 *   - startChat → 后台 runRouterChat，pushChunk/pushProgress/onSuspend 翻译成
 *     `ChatStreamEvent` 投递到 D1-05 的 RunBus；workflow 结束 / 抛错 publish 终态。
 *   - resumeChat → 用新 session 走 Mastra resume，事件管线同上。
 *
 * 切分：
 *   - 本文件负责事件**桥接** + 后台启动 + 终态广播；真 Mastra / agents / llmCaller
 *     构造在 `assemble-mastra.ts`（下一切片）。runner 作为依赖注入，便于单测不打真 LLM。
 */

import { logResearchAuthority } from "./research-authority-log";
import type { Surreal } from "surrealdb";
import {
  createDefaultAiContextSnapshot,
  type AiContextSnapshot,
  type AiChatMessage,
  type AiMessageChunkEvent,
  type AiProgressEvent,
  type ChatStreamEvent,
  type ResumeDecision,
  type WorkflowSuspendedEvent,
} from "@surreal-ck/shared";
import type { AiChatService, RunTerminalOutcome } from "../routes/ai-chat";
import type { RouterPlan } from "../../ai/mastra/workflows/router-classifier";
import type { OpenContentResearchSession } from "../../ai/mastra/workflows/router-workflow";
import type { RunBus } from "./run-bus";
import { closeSurrealBounded } from "../db/surreal-close";

/**
 * 对 `runRouterChat` / Mastra resume 的最小抽象，便于单测打桩：
 * - 单测注入 fake runner 验证桥接行为
 * - 生产由 assemble-mastra 提供把 Mastra + agents + llmCaller 串起来的实现
 */
export type ChatRunner = (input: {
  text: string;
  runId: string;
  signal?: AbortSignal;
  /** 本 run 的绝对期限（epoch ms）——诊断器折算单操作剩余上界用。 */
  deadlineAt?: number;
  streamId: string;
  surrealSession: Surreal;
  assertWritable?: () => Promise<void>;
  /** 调用者 OIDC subject；stream 授权和 Mastra 上下文识别用，DB 归因走 caller session 的 $auth。 */
  ownerSubject: string;
  userContext: AiContextSnapshot;
  /** 确定性路由（如 composer 资源检索模式）；缺省走 LLM classifier。 */
  planOverride?: RouterPlan;
  /** LCA06：调用者 content_reader 窗口工厂（runtime 注入；缺席 = 不做平台语料研究）。 */
  openContentSession?: OpenContentResearchSession;
  pushChunk: (e: AiMessageChunkEvent) => void;
  pushProgress: (e: AiProgressEvent) => void;
  onSuspend: (e: WorkflowSuspendedEvent) => void;
}) => Promise<{ runId: string; finalText: string; status: "success" | "suspended" }>;

export type ChatResumer = (input: {
  runId: string;
  signal?: AbortSignal;
  /** 本 run 的绝对期限（epoch ms）。 */
  deadlineAt?: number;
  streamId: string;
  decision: ResumeDecision;
  surrealSession: Surreal;
  assertWritable?: () => Promise<void>;
  /** 调用者 OIDC subject；stream 授权和 Mastra 上下文识别用，DB 归因走 caller session 的 $auth。 */
  ownerSubject: string;
  userContext: AiContextSnapshot;
  openContentSession?: OpenContentResearchSession;
  pushChunk: (e: AiMessageChunkEvent) => void;
  pushProgress: (e: AiProgressEvent) => void;
  onSuspend: (e: WorkflowSuspendedEvent) => void;
}) => Promise<{ runId: string; finalText: string; status: "success" | "suspended" | "cancelled" }>;

export type CreateAiChatServiceOptions = {
  runBus: RunBus;
  runner: ChatRunner;
  maxRunMs?: number;
  /** 可选：resume 用；未注入时 resumeChat 抛 not-implemented。 */
  resumer?: ChatResumer;
  /** resume 时 userContext 的回填策略；默认空快照（workflow 已持久化 state，runtime userContext 仅兜底）。 */
  resumeUserContextFallback?: AiContextSnapshot;
};

/** 把 router workflow runtime 事件桥接到 RunBus。返回三个 pusher + 一个 done/error 终态广播。 */
function bridgeToBus(bus: RunBus, runId: string) {
  const latency = chatLatency();
  let terminalPublished = false;
  let finalEvent: Extract<ChatStreamEvent, { kind: "done" }> | undefined;
  let proofs: import("@surreal-ck/shared").AiDeliveryProof[] = [];
  let active = true;
  const emit = (event: ChatStreamEvent) => {
    if (!active) return;
    if (event.kind === "done") { terminalPublished = true; finalEvent = event; return; }
    if (event.kind === "error") { terminalPublished = true; finalEvent = undefined; }
    if (latency) {
      if (event.kind === "progress") latency.mark("firstProgressPublished");
      else if (event.kind === "chunk" && typeof event.text === "string" && event.text.trim()) latency.mark("firstTextPublished");
    }
    bus.publish(runId, event);
  };
  return {
    async commit(onResult?: (event: Extract<ChatStreamEvent, { kind: "done" }>, proofs: import("@surreal-ck/shared").AiDeliveryProof[]) => Promise<void>, onTerminal?: (outcome: RunTerminalOutcome) => void | Promise<void>) {
      if (!finalEvent) throw new Error("chat completed without a deliverable result");
      await onResult?.(finalEvent, proofs);
      if (!active) throw new Error("chat-run-deadline");
      await onTerminal?.("success");
      if (!active) return;
      bus.publish(runId, finalEvent);
      active = false;
    },
    stop() { active = false; },
    pushChunk(e: AiMessageChunkEvent) {
      // workflow 的 chunk 有三种 type：delta / error / done。各自映射成 ChatStreamEvent kind。
      if (e.type === "delta") {
        emit({ kind: "chunk", runId, text: e.text });
      } else if (e.type === "done") {
        proofs = e.deliveryProof ?? [];
        emit({ kind: "done", runId, message: e.message, toolCalls: e.toolCalls });
      } else if (e.type === "error") {
        emit({ kind: "error", runId, code: "chat-error" });
      }
    },
    pushProgress(e: AiProgressEvent) {
      emit({ kind: "progress", runId, progress: e });
    },
    onSuspend(e: WorkflowSuspendedEvent) {
      if (active && e.kind === "authorization_changed") {
        logResearchAuthority(runId, { stage: "workflow_suspend",
          kind: e.restart ? "legacy_result_requires_new_research" : (e.retryCause ?? "authorization_changed") });
      }
      emit({ kind: "suspend", runId, payload: e });
    },
    publishErrorIfNotTerminal(cause: unknown, interrupted = false) {
      // PG-1：具名错误（ai-tool-timeout / ai-caller-query-timeout / ai-run-cancelled 等）
      // 保留稳定 code 透出，让用户可见失败归因；无名错误仍归 chat-failed。
      const namedCode = !interrupted && typeof cause === "object" && cause !== null
        && typeof (cause as { code?: unknown }).code === "string"
          ? (cause as { code: string }).code
          : undefined;
      emit({ kind: "error", runId, code: interrupted ? "ai-stream-interrupted" : (namedCode ?? "chat-failed") });
    },
    /**
     * 终态兜底：runner/resumer resolve 出终态却没有投递任何 done/error 时补发。
     * 典型场景：resume 命中持久化 success 快照短路返回，RunBus 终态缓存已过期，
     * 新订阅者只剩心跳——必须保证终态可达。已发过终态则不动（不重复发布）。
     */
    ensureTerminal(result: { finalText: string; status: "success" | "suspended" | "cancelled" }, userContext: AiContextSnapshot) {
      if (terminalPublished) return;
      if (result.status === "success") {
        const message: AiChatMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          content: result.finalText,
          ...(result.finalText ? {} : { replyParts: [{ code: "noReply" }] }),
          createdAt: new Date().toISOString(),
          context: userContext,
        };
        emit({ kind: "done", runId, message, toolCalls: [] });
      } else if (result.status === "cancelled") {
        emit({ kind: "error", runId, code: "chat-run-ended" });
      }
      // suspended 且未发 suspend 事件时没有可伪造的 payload，不补发。
    },
  };
}

async function closeCallerSession(session: Surreal): Promise<void> {
  const close = (session as unknown as { close?: () => Promise<unknown> | unknown }).close;
  if (typeof close === "function") {
    await closeSurrealBounded({ close: async () => { await close.call(session); } });
  }
}

export function createAiChatService(options: CreateAiChatServiceOptions): AiChatService {
  const { runBus, runner, resumer } = options;

  return {
    async startChat({ runId, message, userContext, surrealSession, ownerSubject, composerMode, openContentSession, assertWritable, onTerminal, onResult }) {
      const bridge = bridgeToBus(runBus, runId);
      // composer 的「搜索资源」模式 = 确定性单步 plan，不经 LLM 路由（RR-011/RR-014 契约）。
      const planOverride: RouterPlan | undefined = composerMode === "resource-search"
        ? [{ category: "resource-retrieval", taskText: message }]
        : undefined;
      // 后台启动：startChat 必须立即 resolve（D1-04 契约），workflow 异步跑完。
      void (async () => {
        let outcome: RunTerminalOutcome = "failed";
        let committed = false;
        const controller = new AbortController();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const maxRunMs = options.maxRunMs ?? 10 * 60_000;
        const deadlineAt = Date.now() + maxRunMs;
        const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error("chat-run-deadline")); }, maxRunMs); });
        try {
          chatLatency()?.mark("workflowStarted");
          const result = await Promise.race([deadline, runner({
            signal: controller.signal,
            deadlineAt,
            text: message,
            runId,
            streamId: runId, // streamId 与 runId 同步，前端无需再额外配对
            surrealSession,
            assertWritable,
            ownerSubject,
            userContext: userContext ?? createDefaultAiContextSnapshot(),
            planOverride,
            openContentSession,
            pushChunk: bridge.pushChunk,
            pushProgress: bridge.pushProgress,
            onSuspend: bridge.onSuspend,
          })]);
          // 执行窗（模型调用）结束即解除 deadline：收口只是落账，不能再被 deadline 抢跑——
          // 否则持久化/结算在飞行中又被判失败，会出现「已交付却释放、或重复收口」的账本错位。
          if (timeout) clearTimeout(timeout);
          // success / suspended：workflow 自己已 publish done（finalize step）；suspended 不发 done。
          bridge.ensureTerminal(result, userContext ?? createDefaultAiContextSnapshot());
          outcome = result.status === "success" ? "success" : "suspended";
          if (outcome === "success") { await bridge.commit(onResult, onTerminal); committed = true; }
        } catch (cause) {
          outcome = "failed";
          // deadline 取消可能先由 runner 的 AbortError 拒绝；两条路径使用同一中断契约。
          bridge.publishErrorIfNotTerminal(cause,
            controller.signal.aborted || (cause instanceof Error && cause.name === "AbortError"));
          bridge.stop();
        } finally {
          if (timeout) clearTimeout(timeout);
          bridge.stop();
          // 计量收口（结算/释放预留）不依赖 WS 是否仍连着。
          try {
            if (!committed) await onTerminal?.(outcome);
          } catch {
            // 终态回调失败不回写 run 结果；失联预留由 deadline 清扫兜底。
          }
          await closeCallerSession(surrealSession);
        }
      })();
    },

    async resumeChat({ runId, decision, surrealSession, ownerSubject, openContentSession, assertWritable, onTerminal, onResult }) {
      if (!resumer) {
        throw new Error("AiChatService: resumer not configured");
      }
      // LCA07：suspend 已被本次 resume 决策消费，旧回放缓存（含那次 suspend）
      // 必须在此分段丢弃——resume 后的新流订阅若回放到旧 suspend，前端会按
      // suspend 语义自关新流，续跑答案永远不可见。同步执行，保证 resume 端点
      // 返回（客户端随即重连 stream）之前分段生效。
      runBus.segment(runId);
      const bridge = bridgeToBus(runBus, runId);
      const userContext = options.resumeUserContextFallback ?? createDefaultAiContextSnapshot();
      void (async () => {
        let outcome: RunTerminalOutcome = "failed";
        let committed = false;
        const controller = new AbortController();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const maxRunMs = options.maxRunMs ?? 10 * 60_000;
        const deadlineAt = Date.now() + maxRunMs;
        const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error("chat-run-deadline")); }, maxRunMs); });
        try {
          const result = await Promise.race([deadline, resumer({
            signal: controller.signal,
            deadlineAt,
            runId,
            streamId: runId,
            decision,
            openContentSession,
            surrealSession,
            assertWritable,
            ownerSubject,
            userContext,
            pushChunk: bridge.pushChunk,
            pushProgress: bridge.pushProgress,
            onSuspend: bridge.onSuspend,
          })]);
          if (timeout) clearTimeout(timeout);
          bridge.ensureTerminal(result, userContext);
          outcome = result.status === "success" ? "success" : result.status === "cancelled" ? "cancelled" : "suspended";
          if (outcome === "success") { await bridge.commit(onResult, onTerminal); committed = true; }
        } catch (cause) {
          outcome = "failed";
          // deadline 取消可能先由 runner 的 AbortError 拒绝；两条路径使用同一中断契约。
          bridge.publishErrorIfNotTerminal(cause,
            controller.signal.aborted || (cause instanceof Error && cause.name === "AbortError"));
          bridge.stop();
        } finally {
          if (timeout) clearTimeout(timeout);
          bridge.stop();
          try {
            if (!committed) await onTerminal?.(outcome);
          } catch {
            // 同上：收口失败不影响 run 结果，deadline 清扫兜底。
          }
          await closeCallerSession(surrealSession);
        }
      })();
    },
  };
}
