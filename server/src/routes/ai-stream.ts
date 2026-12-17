import { Hono } from "hono";
import type { ChatStreamEvent } from "@surreal-ck/shared";
import type { AppBindings } from "../hono-types";
import type { RunBus } from "../ai/run-bus";
import type { RunRegistry } from "../ai/run-registry";
import { upgradeWebSocket } from "../websocket";
import { registerStreamClose } from "../stream-restart";

/** WS 写出 / 关闭抽象，便于把握手 + 转发逻辑与 Bun WSContext 解耦做单测。 */
export type StreamSink = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
};

export type AttachStreamInput = {
  runId: string;
  streamToken: string;
  afterSequence?: number;
  afterSegment?: string;
  registry: RunRegistry;
  bus: RunBus;
  sink: StreamSink;
};

export type AttachStreamResult =
  | { ok: true; detach: () => void }
  | { ok: false; status: number; code: string };

/**
 * 把一个已建立的 WS（sink）接到 RunBus：先校验 streamToken→runId→owner，
 * 通过后订阅 runId，按序号补发客户端尚未处理的事件，再接后续。把每条事件
 * 序列化成一行 JSON 发给客户端；遇到 done / error 终态则关闭 WS。
 *
 * 校验失败返回 { ok:false, status, code }，由调用方决定怎么拒（HTTP 403 或 WS close）。
 * workflow 本身在后台进程继续跑——关 WS 不影响它，客户端可重连再订阅。
 */
export function attachStream(input: AttachStreamInput): AttachStreamResult {
  const { runId, streamToken, afterSequence = 0, afterSegment, registry, bus, sink } = input;

  const record = registry.resolveStreamToken({ runId, streamToken });
  if (!record) {
    // token 不匹配 / 过期 / 非本人持有 → 统一 403，不泄漏 run 是否存在。
    return { ok: false, status: 403, code: "stream-forbidden" };
  }

  let closed = false;
  // 终态可能在 backlog 回放阶段（subscribe 同步触发 listener）就到达，
  // 此时 unsubscribe 尚未返回——用可变 ref 延后取，避免 TDZ。
  let unsubscribe: (() => void) | undefined;

  function detach() {
    unsubscribe?.();
  }

  unsubscribe = bus.subscribe(runId, (event, sequence, segmentId) => {
    const terminal = event.kind === "done" || event.kind === "error";
    if (closed || (!terminal && segmentId === afterSegment && sequence <= afterSequence)) return;
    sink.send(JSON.stringify({ ...event, sequence, segmentId }));
    if (record.latency) {
      if (event.kind === "progress") record.latency.mark("firstProgressSent");
      else if (event.kind === "chunk" && typeof event.text === "string" && event.text.trim()) record.latency.mark("firstTextSent");
    }
    if (terminal) {
      closed = true;
      detach();
      sink.close(1000, "stream-complete");
    }
  });

  if (closed) detach();
  return { ok: true, detach };
}

export type AiStreamRoutesDeps = {
  registry: RunRegistry;
  bus: RunBus;
};

const HEARTBEAT_MS = 25_000;

/**
 * `/api/chat/stream?runId=&streamToken=&after=` —— 只推送 router workflow 运行过程事件，
 * 不转发 SurrealDB LIVE（数据行变更由浏览器直连 SurrealDB LIVE SELECT）。
 *
 * 不允许把 OIDC token 放进 query string（代理 / 日志泄漏）；鉴权用 POST /api/chat
 * 返回的短期 streamToken（run-scoped，TTL 5min）。
 */
export function createAiStreamRoutes(deps: AiStreamRoutesDeps) {
  const routes = new Hono<AppBindings>();

  routes.get(
    "/api/chat/stream",
    upgradeWebSocket((c) => {
      const runId = c.req.query("runId") ?? "";
      const streamToken = c.req.query("streamToken") ?? "";
      const after = Number(c.req.query("after"));
      const afterSequence = Number.isSafeInteger(after) && after > 0 ? after : 0;
      const afterSegment = c.req.query("afterSegment");
      let disconnected = false;
      let attached: AttachStreamResult | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let unregisterRestart: (() => void) | undefined;
      let stopWatching: (() => void) | undefined;
      function detach() {
        disconnected = true;
        if (heartbeat) clearInterval(heartbeat);
        unregisterRestart?.();
        stopWatching?.();
        if (attached?.ok) attached.detach();
      }

      return {
        async onOpen(_evt, ws) {
          const record = deps.registry.resolveStreamToken({ runId, streamToken });
          try {
            if (!record) throw new Error("stream-forbidden");
            // 先登记再等待异步授权，避免成员变更落在检查与订阅之间。
            stopWatching = deps.registry.watchStream(record, () => {
              detach();
              ws.close(1008, "stream-forbidden");
            });
            record.latency?.mark("streamOpened");
            await record.authorize?.();
            record.latency?.mark("streamAuthorized");
            if (disconnected) return;
          } catch {
            if (!disconnected) { detach(); ws.close(1008, "stream-forbidden"); }
            return;
          }
          let completed = false;
          const sink: StreamSink = {
            send: (data) => ws.send(data),
            close: (code, reason) => { completed = true; ws.close(code, reason); },
          };
          attached = attachStream({ runId, streamToken, afterSequence, afterSegment, registry: deps.registry, bus: deps.bus, sink });
          if (!attached.ok) {
            // 鉴权失败：WS 已升级，只能用 close code 拒（1008 = policy violation）。
            ws.close(1008, attached.code);
            return;
          }
          if (completed) return;
          heartbeat = setInterval(() => {
            ws.send(JSON.stringify({ kind: "ping", runId } satisfies ChatStreamEvent));
          }, HEARTBEAT_MS);
          unregisterRestart = registerStreamClose((code, reason) => {
            try { ws.close(code, reason); } catch { /* 已关闭 */ }
          });
        },
        onClose: detach,
      };
    }),
  );

  return routes;
}
