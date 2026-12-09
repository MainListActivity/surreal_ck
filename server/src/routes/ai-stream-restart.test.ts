import { expect, test } from "bun:test";
import type { ChatStreamEvent } from "@surreal-ck/shared";
import { createApp } from "../app";
import { createRunBus } from "../ai/run-bus";
import { createRunRegistry } from "../ai/run-registry";
import { closeStreamsForRestart, activeStreamCloseCount } from "../stream-restart";

/**
 * 发布重启回归：SIGTERM 关停序列以 1012（service restart）主动关闭存活流，
 * 客户端据此立即重连而不是挂到 drain 超时（1006）再按普通退避等待。
 *
 * 断言：
 *   1. 流式进行中调用 closeStreamsForRestart()（startup 关停序列的同一步骤），
 *      客户端在毫秒级收到 close 1012——不是 1000/1006，也不需要等心跳超时；
 *   2. 已交付的事件帧带单调序号——客户端持游标续传时凭序号去重，
 *      重连 after=<cursor> 只拿增量、不产生重复副作用（重复 chunk/重复工具帧）；
 *   3. 重连（同一节点尚存活、run 未终结的 drain 窗口场景）用 after 游标续订，
 *      只收到游标之后的事件，终态送达后以 1000 正常关闭；
 *   4. 连接关闭后注册表反注册——重复关停不会向已死连接重复发关闭帧。
 */

type Frame = { event: ChatStreamEvent & { sequence?: number; segmentId?: string }; at: number };

function connectClient(port: number, runId: string, streamToken: string, after?: number, afterSegment?: string) {
  const frames: Frame[] = [];
  const t0 = Date.now();
  const query = after !== undefined ? `&after=${after}${afterSegment ? `&afterSegment=${afterSegment}` : ""}` : "";
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/chat/stream?runId=${runId}&streamToken=${streamToken}${query}`);
  const closed = new Promise<{ code: number; at: number }>((resolve) => {
    socket.onclose = (e) => resolve({ code: e.code, at: Date.now() - t0 });
  });
  const opened = new Promise<void>((resolve) => {
    socket.onopen = () => resolve();
  });
  socket.onmessage = (e) => {
    frames.push({ event: JSON.parse(String(e.data)), at: Date.now() - t0 });
  };
  return { socket, frames, closed, opened };
}

const chunk = (runId: string, text: string) =>
  ({ kind: "chunk", runId, payload: { text } }) as unknown as ChatStreamEvent;

test("流式进行中关停：1012 毫秒级送达；after 游标续传无重复事件、终态正常收口", async () => {
  const registry = createRunRegistry();
  const bus = createRunBus();
  const { streamToken } = registry.register({ runId: "restart-run", ownerSubject: "member", authorize: async () => {} });
  const app = createApp({ runRegistry: registry, runBus: bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch, websocket: app.websocket });

  try {
    // ── 阶段 1：客户端 A 连上，run 交付两个 chunk ─────────────────
    const a = connectClient(server.port, "restart-run", streamToken);
    await a.opened;
    bus.publish("restart-run", chunk("restart-run", "第一段"));
    bus.publish("restart-run", chunk("restart-run", "第二段"));
    await new Promise((r) => setTimeout(r, 300));
    const aChunks = a.frames.filter((f) => f.event.kind === "chunk");
    expect(aChunks.length).toBe(2);
    const lastSeq = aChunks[aChunks.length - 1].event.sequence;
    const lastSegment = aChunks[aChunks.length - 1].event.segmentId;
    expect(typeof lastSeq).toBe("number");
    expect(typeof lastSegment).toBe("string");
    expect(activeStreamCloseCount()).toBe(1);

    // ── 阶段 2：SIGTERM 关停序列主动关闭流（startup shutdown 的同一步骤）──
    const closeStart = Date.now();
    const closedCount = closeStreamsForRestart();
    expect(closedCount).toBe(1);
    const aClose = await a.closed;
    // 必须毫秒级送达（drain 是 10s 量级；1012 的意义就是不等 drain）。
    expect(Date.now() - closeStart).toBeLessThan(2000);
    expect(aClose.code).toBe(1012);
    // 反注册：注册表清空，重复关停不再触碰这条连接。
    expect(activeStreamCloseCount()).toBe(0);
    expect(closeStreamsForRestart()).toBe(0);

    // ── 阶段 3：drain 窗口内 run 仍在执行——客户端持游标重连同一节点 ──
    // （发布期间客户端实际落到桥接/新进程，那里 registry 未命中会拿 503 退避；
    //  本测试覆盖的是续传层语义本身：游标之后只有增量，无重复帧。）
    bus.publish("restart-run", chunk("restart-run", "第三段"));
    const b = connectClient(server.port, "restart-run", streamToken, lastSeq, lastSegment);
    await b.opened;
    bus.publish("restart-run", { kind: "done", runId: "restart-run", message: { id: "m1", role: "assistant", content: "重启窗口内完成的答案", createdAt: new Date().toISOString() } as never, toolCalls: [] });
    const bClose = await b.closed;
    expect(bClose.code).toBe(1000);

    const bChunks = b.frames.filter((f) => f.event.kind === "chunk");
    // 游标之后只有「第三段」——开头两段不得重放（重复 chunk = 用户可见的重复输出）。
    expect(bChunks.length).toBe(1);
    expect((bChunks[0].event as { payload?: { text?: string } }).payload?.text).toBe("第三段");
    const bDones = b.frames.filter((f) => f.event.kind === "done");
    expect(bDones.length).toBe(1);
    // 序号严格递增且无重复（客户端去重逻辑依赖此不变式）。
    const seqs = b.frames.filter((f) => typeof f.event.sequence === "number").map((f) => f.event.sequence!);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
    // A 连接生命周期内不得收到 1012 之后的任何帧（关闭即终局，无半帧泄漏）。
    expect(a.frames.every((f) => f.at < aClose.at)).toBe(true);
  } finally {
    server.stop(true);
  }
}, 15_000);

test("未注册流式连接的 run：关停零关闭、不报错（注册表幂等）", () => {
  expect(closeStreamsForRestart()).toBe(0);
});
