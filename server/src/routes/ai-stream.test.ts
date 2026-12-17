import { describe, expect, test } from "bun:test";
import type { ChatStreamEvent, ChatStreamFrame } from "@surreal-ck/shared";
import { createApp } from "../app";
import { ChatLatency } from "../ai/chat-latency";
import { createRunBus } from "../ai/run-bus";
import { createRunRegistry } from "../ai/run-registry";
import { attachStream, createAiStreamRoutes, type StreamSink } from "./ai-stream";
import { websocket } from "../websocket";

function fakeSink() {
  const sent: string[] = [];
  let closed: { code?: number; reason?: string } | undefined;
  const sink: StreamSink = {
    send: (data) => sent.push(data),
    close: (code, reason) => {
      closed = { code, reason };
    },
  };
  return {
    sink,
    sent,
    events: () => sent.map((s) => JSON.parse(s) as ChatStreamFrame),
    get closed() {
      return closed;
    },
  };
}

describe("attachStream", () => {
  test("streamToken 校验通过 → 回放缓存事件并接续后续；done 终态后关闭", () => {
    const registry = createRunRegistry();
    const bus = createRunBus();
    const latency = new ChatLatency();
    const { streamToken } = registry.register({ runId: "run-1", ownerSubject: "alice", latency });
    bus.publish("run-1", { kind: "progress", runId: "run-1", progress: { kind: "routing", runId: "run-1" } });

    const f = fakeSink();
    const result = attachStream({ runId: "run-1", streamToken, registry, bus, sink: f.sink });
    expect(result.ok).toBe(true);

    // 已缓存的 progress 被回放
    expect(f.events().map((e) => e.kind)).toEqual(["progress"]);
    expect(latency.snapshot().stages.firstProgressSent).toEqual(expect.any(Number));

    // 后续 chunk 接续推送
    bus.publish("run-1", { kind: "chunk", runId: "run-1", text: "嗨" });
    expect(f.events().map((e) => e.kind)).toEqual(["progress", "chunk"]);
    expect(latency.snapshot().stages.firstTextSent).toEqual(expect.any(Number));

    // done → 仍推给客户端，然后关闭 WS
    bus.publish("run-1", { kind: "done", runId: "run-1", message: {} as never, toolCalls: [] });
    expect(f.events().map((e) => e.kind)).toEqual(["progress", "chunk", "done"]);
    expect(f.closed).toBeDefined();
  });

  test("诊断不阻塞旧形态 chunk 回放，也不将其误记为新协议首正文", () => {
    const registry = createRunRegistry();
    const bus = createRunBus();
    const latency = new ChatLatency();
    const { streamToken } = registry.register({ runId: "run-1", ownerSubject: "alice", latency });
    bus.publish("run-1", { kind: "chunk", runId: "run-1", payload: { text: "旧帧" } } as unknown as ChatStreamEvent);
    const f = fakeSink();
    expect(attachStream({ runId: "run-1", streamToken, registry, bus, sink: f.sink }).ok).toBe(true);
    expect(latency.snapshot().stages.firstTextSent).toBeUndefined();
    bus.publish("run-1", { kind: "chunk", runId: "run-1", text: "新帧" });
    expect(f.events()).toMatchObject([
      { kind: "chunk", payload: { text: "旧帧" }, sequence: 1 },
      { kind: "chunk", text: "新帧", sequence: 2 },
    ]);
    expect(latency.snapshot().stages.firstTextSent).toEqual(expect.any(Number));
  });

  test("streamToken 不匹配（别人的 run / 伪造 token）→ 403，且不订阅任何事件", () => {
    const registry = createRunRegistry();
    const bus = createRunBus();
    registry.register({ runId: "run-1", ownerSubject: "alice" });

    const f = fakeSink();
    const result = attachStream({ runId: "run-1", streamToken: "forged", registry, bus, sink: f.sink });

    expect(result).toMatchObject({ ok: false, status: 403, code: "stream-forbidden" });

    // 即便之后 run 真的产出事件，也不会推给这个未授权 sink
    bus.publish("run-1", { kind: "chunk", runId: "run-1", text: "leak?" });
    expect(f.sent).toEqual([]);
  });

  test("done 之后才连上的迟到订阅者（TTL 内）也能回放到 done 并随即被关闭", () => {
    const registry = createRunRegistry();
    const bus = createRunBus();
    const { streamToken } = registry.register({ runId: "run-1", ownerSubject: "alice" });
    bus.publish("run-1", { kind: "chunk", runId: "run-1", text: "hi" });
    bus.publish("run-1", { kind: "done", runId: "run-1", message: {} as never, toolCalls: [] });

    const f = fakeSink();
    const result = attachStream({ runId: "run-1", streamToken, registry, bus, sink: f.sink });

    expect(result.ok).toBe(true);
    expect(f.events().map((e) => e.kind)).toEqual(["chunk", "done"]);
    expect(f.closed).toBeDefined();
  });

  test("error 终态会回放给迟到订阅者并关闭 stream", () => {
    const registry = createRunRegistry();
    const bus = createRunBus();
    const { streamToken } = registry.register({ runId: "run-1", ownerSubject: "alice" });
    bus.publish("run-1", { kind: "error", runId: "run-1", code: "chat-failed", message: "storage failed" });

    const f = fakeSink();
    const result = attachStream({ runId: "run-1", streamToken, registry, bus, sink: f.sink });

    expect(result.ok).toBe(true);
    expect(f.events()).toEqual([{ kind: "error", runId: "run-1", code: "chat-failed", message: "storage failed", sequence: 1, segmentId: expect.any(String) }]);
    expect(f.closed).toBeDefined();
  });
});

test("跨 origin 的旧执行段游标不会吞掉新段正文或终态", () => {
  const runId = "segmented";
  const original = createRunBus();
  const registry = createRunRegistry();
  const { streamToken } = registry.register({ runId, ownerSubject: "alice" });
  for (const text of ["一", "二", "三"]) original.publish(runId, { kind: "chunk", runId, text });
  const old = fakeSink();
  attachStream({ runId, streamToken, registry, bus: original, sink: old.sink });
  const cursor = old.events().at(-1)!;

  const resumed = createRunBus();
  resumed.segment(runId);
  resumed.publish(runId, { kind: "chunk", runId, text: "续跑正文" });
  resumed.publish(runId, { kind: "done", runId, message: {} as never, toolCalls: [] });
  const next = fakeSink();
  attachStream({ runId, streamToken, registry, bus: resumed, sink: next.sink,
    afterSequence: cursor.sequence, afterSegment: cursor.segmentId });
  expect(next.events().map(frame => frame.kind)).toEqual(["chunk", "done"]);
  const current = next.events()[0]!.segmentId;
  expect(current).toBeString();
  expect(current).not.toBe(cursor.segmentId);
  expect(next.closed?.code).toBe(1000);

  const terminal = fakeSink();
  attachStream({ runId, streamToken, registry, bus: resumed, sink: terminal.sink, afterSequence: 999, afterSegment: current });
  expect(terminal.events().map(frame => frame.kind)).toEqual(["done"]);
  expect(terminal.closed?.code).toBe(1000);
});

test("WS 重连从 after 游标继续，决策续跑后的序号保持递增", async () => {
  const registry = createRunRegistry();
  const bus = createRunBus();
  const runId = "interrupted";
  const { streamToken } = registry.register({ runId, ownerSubject: "member", authorize: async () => {} });
  bus.publish(runId, { kind: "progress", runId, progress: { kind: "routing", runId } });
  bus.segment(runId);
  bus.publish(runId, { kind: "chunk", runId, text: "已经收到" });
  bus.publish(runId, { kind: "chunk", runId, text: "待补取" });
  const recorded = fakeSink();
  const attached = attachStream({ runId, streamToken, registry, bus, sink: recorded.sink });
  if (attached.ok) attached.detach();
  const segmentId = recorded.events()[0]!.segmentId;
  expect(segmentId).toBeString();
  const routes = createAiStreamRoutes({ registry, bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: routes.fetch, websocket });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/chat/stream?runId=${runId}&streamToken=${streamToken}&after=2&afterSegment=${segmentId}`);
  const frames: ChatStreamFrame[] = [];
  try {
    const code = await new Promise<number>((resolve, reject) => {
      socket.onerror = () => reject(new Error("local WS failed"));
      socket.onclose = (event) => resolve(event.code);
      socket.onmessage = (event) => {
        const frame = JSON.parse(String(event.data)) as ChatStreamFrame;
        frames.push(frame);
        if (frame.kind === "chunk") bus.publish(runId, { kind: "done", runId, message: {} as never, toolCalls: [] });
      };
    });
    expect(code).toBe(1000);
    expect(frames).toEqual([
      { kind: "chunk", runId, sequence: 3, segmentId, text: "待补取" },
      { kind: "done", runId, sequence: 4, segmentId, message: {}, toolCalls: [] },
    ]);
  } finally {
    socket.close();
    server.stop(true);
  }
});


test("installed Bun/Hono WS sends a real 25s heartbeat, then closes exactly after done", async () => {
  const registry = createRunRegistry(); const bus = createRunBus();
  const { streamToken } = registry.register({ runId: "long", ownerSubject: "member", authorize: async () => {} });
  const app = createApp({ runRegistry: registry, runBus: bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch, websocket: app.websocket });
  const frames: ChatStreamEvent[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/chat/stream?runId=long&streamToken=${streamToken}`);
  try {
    await new Promise<void>((resolve, reject) => { socket.onerror = () => reject(new Error("local WS failed")); socket.onmessage = e => {
      const frame = JSON.parse(String(e.data)) as ChatStreamEvent; frames.push(frame);
      if (frame.kind === "ping") { bus.publish("long", { kind: "done", runId: "long", message: {} as never, toolCalls: [] }); }
    }; socket.onclose = e => { expect(e.code).toBe(1000); resolve(); }; });
    expect(frames.map(e => e.kind)).toEqual(["ping", "done"]);
  } finally { socket.close(); server.stop(true); }
}, 35_000);

test("cached result is not sent when current WS authorization rejects", async () => {
  const registry = createRunRegistry(); const bus = createRunBus();
  const { streamToken } = registry.register({ runId: "revoked", ownerSubject: "member", authorize: async () => { throw new Error("revoked"); } });
  bus.publish("revoked", { kind: "done", runId: "revoked", message: {} as never, toolCalls: [] });
  const routes = createAiStreamRoutes({ registry, bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: routes.fetch, websocket });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/chat/stream?runId=revoked&streamToken=${streamToken}`);
  let frames = 0;
  try { await new Promise<void>(resolve => { socket.onmessage = () => frames++; socket.onclose = e => { expect(e.code).toBe(1008); resolve(); }; }); expect(frames).toBe(0); }
  finally { socket.close(); server.stop(true); }
});

test("WS closed while authorization is pending does not attach late or send cached result", async () => {
  const registry = createRunRegistry(); const bus = createRunBus();
  let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; }); const held = new Promise<void>(r => { release = r; });
  const { streamToken } = registry.register({ runId: "closing", ownerSubject: "member", authorize: async () => { entered(); await held; } });
  const routes = createAiStreamRoutes({ registry, bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: routes.fetch, websocket });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/chat/stream?runId=closing&streamToken=${streamToken}`);
  try {
    await Promise.all([started, new Promise<void>(r => { if (socket.readyState === WebSocket.OPEN) r(); else socket.onopen = () => r(); })]);
    const closed = new Promise<void>(r => { socket.onclose = () => r(); }); socket.close(); await closed; release();
    await Bun.sleep(10);
    bus.publish("closing", { kind: "done", runId: "closing", message: {} as never, toolCalls: [] });
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  } finally { release(); socket.close(); server.stop(true); }
});

test("成员撤权只关本库本人已连接的 AI 流，不取消或删除运行记录", async () => {
  const registry = createRunRegistry();
  const bus = createRunBus();
  const runId = "membership";
  const { streamToken } = registry.register({ runId, ownerSubject: "one", ownerDatabase: "test" });
  const routes = createAiStreamRoutes({ registry, bus });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: routes.fetch, websocket });
  const url = new URL("ws://127.0.0.1:" + server.port + "/api/chat/stream");
  url.searchParams.set("runId", runId);
  url.searchParams.set("streamToken", streamToken);
  const socket = new WebSocket(url.toString());
  const received: string[] = [];
  try {
    const code = await new Promise<number>((resolve, reject) => {
      socket.onerror = () => reject(new Error("local WS failed"));
      socket.onclose = event => resolve(event.code);
      socket.onmessage = event => {
        received.push(JSON.parse(event.data).text);
        registry.disconnectMember("test", "one");
        bus.publish(runId, { kind: "chunk", runId, text: "after" });
      };
      socket.onopen = () => {
        registry.disconnectMember("other", "one");
        registry.disconnectMember("test", "other");
        bus.publish(runId, { kind: "chunk", runId, text: "before" });
      };
    });
    expect(code).toBe(1008);
    expect(received).toEqual(["before"]);
    expect(registry.get(runId)?.ownerSubject).toBe("one");
  } finally { socket.close(); server.stop(true); }
});
