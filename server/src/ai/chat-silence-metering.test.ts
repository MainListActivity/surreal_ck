import { expect, test } from "bun:test";
import type { Surreal } from "surrealdb";
import type { AiContextSnapshot, ChatStreamEvent } from "@surreal-ck/shared";
import { createRunBus } from "./run-bus";
import { createAiChatService } from "./chat-service";

/**
 * 长模型静默期的计量行为实证（陈旧 PR #126 残余核验项的计量半边）。
 *
 * 计量规则（`ai-allowance/service.ts`，此处验证合成正确性而非重测规则本身）：
 *   - reserve 在 run 启动前一次（路由层，幂等键 = run 级；service.test.ts 已证幂等）；
 *   - run 成功交付 → finishByRun(success) → settle 结算一次；
 *   - run 失败/超时/取消 → finishByRun(failure|cancelled) → release 释放预留（不扣费）；
 *   - finishByRun 幂等（只作用于 status="reserved" 的预留，重复调用不产生二次扣费）。
 *
 * 本文件证明静默场景下的合成行为：
 *   1. 模型长时间静默但最终成功的 run：终态回调恰好一次、outcome=success、done 只发一次
 *      ——计量链据此恰好结算一次；
 *   2. 静默撞上 deadline（超时）的 run：outcome=failed 恰好一次、错误终态 code 稳定
 *      ——计量链据此释放预留（超时不扣费）；
 *   3. 终态回调不依赖任何 WS 订阅者是否在线（onTerminal 在 finally 中无条件执行）。
 */

const ctx: AiContextSnapshot = {
  route: { screen: "home" },
  workbook: null,
  sheet: null,
  selectedRow: null,
  contextHint: "",
};
const fakeSession = { async close() {} } as unknown as Surreal;

function collect(bus: ReturnType<typeof createRunBus>, runId: string) {
  const events: ChatStreamEvent[] = [];
  bus.subscribe(runId, (e) => events.push(e));
  return events;
}

test("静默后成功：终态回调 outcome=success 恰好一次，done 事件恰好一次（计量链结算一次）", async () => {
  const bus = createRunBus();
  const events = collect(bus, "silent-success");
  const outcomes: string[] = [];
  let runnerCalls = 0;
  const service = createAiChatService({
    runBus: bus,
    // 模型静默 80ms（相对 5ms 级测试时长已经是「长」静默；计时语义与长短无关，
    // 传输层的长静默实证在 ai-stream-silence.test.ts）后一次性交付，期间零事件。
    runner: async (input) => {
      runnerCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      input.pushChunk({ type: "done", runId: input.runId, message: { id: "m", role: "assistant", content: "答案", createdAt: new Date().toISOString() } as never, toolCalls: [] });
      return { runId: input.runId, finalText: "答案", status: "success" };
    },
  });

  await service.startChat({
    runId: "silent-success",
    message: "x",
    userContext: ctx,
    surrealSession: fakeSession,
    ownerSubject: "member",
    onTerminal: (outcome) => { outcomes.push(outcome); },
  });
  await new Promise((r) => setTimeout(r, 200));

  expect(runnerCalls).toBe(1);
  expect(outcomes).toEqual(["success"]);
  expect(events.filter((e) => e.kind === "done")).toHaveLength(1);
  expect(events.filter((e) => e.kind === "error")).toHaveLength(0);
});

test("静默撞 deadline：outcome=failed 恰好一次 + 稳定中断 code（计量链据此释放预留，超时不扣费）", async () => {
  const bus = createRunBus();
  const events = collect(bus, "silent-timeout");
  const outcomes: string[] = [];
  const service = createAiChatService({
    runBus: bus,
    maxRunMs: 60,
    // 模型永远静默（不出 token、不结束）——deadline 必须接管。
    runner: async (input) => {
      await new Promise((r) => setTimeout(r, 5_000));
      return { runId: input.runId, finalText: "不该到达", status: "success" };
    },
  });

  await service.startChat({
    runId: "silent-timeout",
    message: "x",
    userContext: ctx,
    surrealSession: fakeSession,
    ownerSubject: "member",
    onTerminal: (outcome) => { outcomes.push(outcome); },
  });
  await new Promise((r) => setTimeout(r, 400));

  expect(outcomes).toEqual(["failed"]);
  const errors = events.filter((e) => e.kind === "error");
  expect(errors).toHaveLength(1);
  expect((errors[0] as { code?: string }).code).toBe("ai-stream-interrupted");
  expect(events.filter((e) => e.kind === "done")).toHaveLength(0);
});

test("无订阅者在线时终态回调照样执行（计量收口不依赖 WS 连接存活）", async () => {
  const bus = createRunBus();
  // 注意：不调用 collect——全程无人订阅 run，模拟客户端早已断开。
  const outcomes: string[] = [];
  const service = createAiChatService({
    runBus: bus,
    runner: async (input) => {
      await new Promise((r) => setTimeout(r, 30));
      input.pushChunk({ type: "done", runId: input.runId, message: { id: "m", role: "assistant", content: "答案", createdAt: new Date().toISOString() } as never, toolCalls: [] });
      return { runId: input.runId, finalText: "答案", status: "success" };
    },
  });

  await service.startChat({
    runId: "silent-unwatched",
    message: "x",
    userContext: ctx,
    surrealSession: fakeSession,
    ownerSubject: "member",
    onTerminal: (outcome) => { outcomes.push(outcome); },
  });
  await new Promise((r) => setTimeout(r, 150));

  expect(outcomes).toEqual(["success"]);
});
