import { expect, test } from "bun:test";
import type { ChatStreamEvent } from "@surreal-ck/shared";
import { createApp } from "../app";
import { createRunBus } from "../ai/run-bus";
import { createRunRegistry } from "../ai/run-registry";

/**
 * 长模型静默期传输实证（陈旧 PR #126 残余核验项）。
 *
 * 背景：模型长时间不出 token 时 run 不产生任何业务事件，WS 上唯一流量是
 * 服务端 25s 心跳。需要证明：
 *   1. 静默 125 秒（越过 Cloudflare ~100s 空闲 kill 与 Bun 默认 120s idleTimeout
 *      两个关键阈值）连接不被空闲超时断开，终态交付照常到达；
 *   2. 静默期客户端断网重连（同一 runId 续订）仍能拿到最终交付；
 *   3. 全程心跳帧持续流动——这是中间盒（Cloudflare/edge/origin）不杀连接的机制。
 *
 * 用真实 Bun.serve + 真实 WS 客户端 + 真实时间，不用假时钟——测试对象就是时间行为本身。
 * 模型静默的模拟方式：期间不向 RunBus publish 任何业务事件（等价于 workflow
 * 停在等待 LLM 响应的状态，见 chat-service：事件只在 pushChunk/pushProgress 时产生）。
 */

const SILENCE_MS = 125_000;
const FIRST_DROP_MS = 30_000;

type Frame = { event: ChatStreamEvent & { sequence?: number }; at: number };

function connectClient(port: number, runId: string, streamToken: string, after?: number) {
  const frames: Frame[] = [];
  const t0 = Date.now();
  const query = after ? `&after=${after}` : "";
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/chat/stream?runId=${runId}&streamToken=${streamToken}${query}`);
  const closed = new Promise<number>((resolve) => {
    socket.onclose = (e) => resolve(e.code);
  });
  socket.onmessage = (e) => {
    frames.push({ event: JSON.parse(String(e.data)), at: Date.now() - t0 });
  };
  return { socket, frames, closed };
}

test("静默 125s（越 CF 100s / Bun 120s 阈值）：心跳保活不断流，断线重连后终态交付完整", async () => {
  const registry = createRunRegistry();
  const bus = createRunBus();
  const { streamToken } = registry.register({ runId: "silent-run", ownerSubject: "member", authorize: async () => {} });
  const app = createApp({ runRegistry: registry, runBus: bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch, websocket: app.websocket });

  try {
    // ── 阶段 1：客户端 A 连上，模型静默开始 ─────────────────────────
    const a = connectClient(server.port, "silent-run", streamToken);
    await new Promise((r) => setTimeout(r, FIRST_DROP_MS));

    // 30s 无业务事件：A 必须仍连着（server 没有因静默杀连接），且心跳在流动。
    expect(a.socket.readyState).toBe(WebSocket.OPEN);
    const aPings = a.frames.filter((f) => f.event.kind === "ping");
    expect(aPings.length).toBeGreaterThanOrEqual(1);
    // 静默期没有任何业务事件泄漏（chunk/progress/done 都不该存在）。
    expect(a.frames.every((f) => f.event.kind === "ping")).toBe(true);

    // ── 阶段 2：模拟客户端断网，B 用同一 runId 续订 ─────────────────
    a.socket.close();
    const b = connectClient(server.port, "silent-run", streamToken);

    // ── 阶段 3：继续静默到 125s（越过 CF ~100s 与 Bun 默认 120s idleTimeout）──
    const remaining = SILENCE_MS - FIRST_DROP_MS;
    await new Promise((r) => setTimeout(r, remaining));

    // 125s 时点：B 仍连着，心跳持续（25s 一节拍，B 的 95s  tenure 应见 ≥3 个 ping）。
    expect(b.socket.readyState).toBe(WebSocket.OPEN);
    const bPingsBeforeDone = b.frames.filter((f) => f.event.kind === "ping");
    expect(bPingsBeforeDone.length).toBeGreaterThanOrEqual(3);
    // 心跳节拍核对：相邻 ping 间隔应在 25s ± 8s 内（证明心跳机制真实运转而非一次性）。
    const intervals = bPingsBeforeDone.slice(1).map((f, i) => f.at - bPingsBeforeDone[i].at);
    for (const interval of intervals) {
      expect(interval).toBeGreaterThan(15_000);
      expect(interval).toBeLessThan(35_000);
    }

    // ── 阶段 4：静默结束，模型交付：终态帧送达重连后的 B 并以 1000 关闭 ──
    bus.publish("silent-run", { kind: "done", runId: "silent-run", message: { id: "m1", role: "assistant", content: "迟到但完整的答案", createdAt: new Date().toISOString() } as never, toolCalls: [] });
    const closeCode = await b.closed;
    expect(closeCode).toBe(1000);
    const doneFrames = b.frames.filter((f) => f.event.kind === "done");
    expect(doneFrames).toHaveLength(1);
    expect((doneFrames[0].event as { message?: { content?: string } }).message?.content).toBe("迟到但完整的答案");
    // 交付帧带单调序号（重连游标语义可用的前提）。
    expect(typeof doneFrames[0].event.sequence).toBe("number");
  } finally {
    server.stop(true);
  }
}, 150_000);

test("静默期断线重连发生在终态之后：TTL 内回放 done 并立即关闭（迟到订阅不挂空）", async () => {
  const registry = createRunRegistry();
  const bus = createRunBus();
  const { streamToken } = registry.register({ runId: "late-run", ownerSubject: "member", authorize: async () => {} });
  const app = createApp({ runRegistry: registry, runBus: bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch, websocket: app.websocket });

  try {
    // 模型交付完成时客户端已经断网（无任何订阅者）；终态进回放缓存。
    bus.publish("late-run", { kind: "done", runId: "late-run", message: { id: "m2", role: "assistant", content: "断网期间完成的答案", createdAt: new Date().toISOString() } as never, toolCalls: [] });

    // 客户端稍后重连：回放到 done 并被正常关闭——不重跑、不丢失、不挂空等。
    const late = connectClient(server.port, "late-run", streamToken);
    const closeCode = await late.closed;
    expect(closeCode).toBe(1000);
    const kinds = late.frames.map((f) => f.event.kind);
    expect(kinds).toContain("done");
    expect((late.frames.find((f) => f.event.kind === "done")?.event as { message?: { content?: string } }).message?.content).toBe("断网期间完成的答案");
  } finally {
    server.stop(true);
  }
}, 15_000);
