import { describe, expect, test } from "bun:test";
import { closeSurrealBounded, ServerCloseBoundedWebSocket } from "./surreal-close";

/** Observe the real close listener installed during this socket's construction.
 * The warning capture is synchronous, never held across a wait, and forwards
 * warnings normally. Association is by connection, not by warning content. */
function observeCloseWarnings(url: string) {
  const lines: unknown[][] = [];
  let constructing = true;
  class ObservedSocket extends ServerCloseBoundedWebSocket {
    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ): void {
      if (!constructing || type !== "close" || listener === null) {
        super.addEventListener(type, listener, options);
        return;
      }
      super.addEventListener(type, event => {
        const warn = console.warn;
        try {
          console.warn = (...args: unknown[]) => { lines.push(args); warn.apply(console, args); };
          if (typeof listener === "function") listener.call(this, event);
          else listener.handleEvent(event);
        } finally { console.warn = warn; }
      }, options);
    }
  }
  const socket = new ObservedSocket(url);
  constructing = false;
  return { socket, lines };
}

function waitForClose(socket: WebSocket) {
  return new Promise<void>(resolve => socket.addEventListener("close", () => resolve(), { once: true }));
}

describe("server Surreal close 有界关闭", () => {
  test("服务端关闭时记录关闭码，不记录地址和原始原因", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, serve) {
        if (serve.upgrade(request)) return undefined;
        return new Response(null, { status: 400 });
      },
      websocket: {
        open(socket) { socket.close(4101, "private reason"); },
        message() {},
      },
    });
    try {
      const { socket, lines } = observeCloseWarnings(`ws://127.0.0.1:${server.port}/private`);
      await waitForClose(socket);
      expect(lines).toEqual([["[surrealdb] websocket closed", {
        code: 4101, wasClean: expect.any(Boolean), localCloseRequested: false,
      }]]);
    } finally {
      server.stop(true);
    }
  });

  test("独立连接重叠关闭时记录各自完整警告", async () => {
    const targetOpened = Promise.withResolvers<() => void>();
    const firstServer = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(request, serve) {
        if (serve.upgrade(request)) return undefined;
        return new Response(null, { status: 400 });
      },
      websocket: {
        open(socket) { targetOpened.resolve(() => socket.close(4101, "first fixture reason")); },
        message() {},
      },
    });
    const secondServer = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(request, serve) {
        if (serve.upgrade(request)) return undefined;
        return new Response(null, { status: 400 });
      },
      websocket: {
        open(socket) { socket.close(4101, "second fixture reason"); },
        message() {},
      },
    });
    try {
      const target = observeCloseWarnings(`ws://127.0.0.1:${firstServer.port}/first`);
      const targetClosed = waitForClose(target.socket);
      const closeTarget = await targetOpened.promise;
      // The first socket is already connected and waiting for its close while
      // a completely independent ordinary socket emits the same warning shape.
      const other = observeCloseWarnings(`ws://127.0.0.1:${secondServer.port}/second`);
      await waitForClose(other.socket);
      const expected = [["[surrealdb] websocket closed", {
        code: 4101, wasClean: expect.any(Boolean), localCloseRequested: false,
      }]];
      expect(other.lines).toEqual(expected);
      expect(target.lines).toEqual([]);
      closeTarget();
      await targetClosed;
      expect(target.lines).toEqual(expected);
      expect(other.lines).toEqual(expected);
    } finally {
      firstServer.stop(true);
      secondServer.stop(true);
    }
  });

  test("SDK close 永不 settle 时按上界放弃等待", async () => {
    const started = performance.now();
    const outcome = await closeSurrealBounded({ close: () => new Promise<never>(() => {}) }, 30);
    expect(outcome).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(200);
  });

  test("对端不完成 close handshake 时终止底层 socket，外层关闭不卡住", async () => {
    let terminateCalls = 0;

    class HangingCloseSocket extends ServerCloseBoundedWebSocket {
      static override closeGraceMs = 20;
      #forceClosing = false;

      override get readyState(): number {
        if (this.#forceClosing && terminateCalls === 0) return ServerCloseBoundedWebSocket.CLOSING;
        return super.readyState;
      }

      override close(code?: number, reason?: string): void {
        this.#forceClosing = true;
        super.close(code, reason);
      }

      override addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void {
        // 模拟 SDK/本类都收不到 close 事件的最坏形态：握手无响应且运行时
        // 也不发 close。这样可以确定性复现 surrealdb.js#750 的悬挂等待。
        if (type === "close") return;
        super.addEventListener(type, listener, options);
      }

      override terminate(): void {
        terminateCalls += 1;
        this.#forceClosing = false;
        (WebSocket.prototype as unknown as { terminate?: () => void }).terminate?.call(this);
      }
    }

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, serve) {
        if (serve.upgrade(request)) return undefined;
        return new Response("websocket required", { status: 400 });
      },
      websocket: {
        open() {},
        message() {},
        close() {},
      },
    });

    try {
      const socket = new HangingCloseSocket(`ws://127.0.0.1:${server.port}`);
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", () => reject(new Error("websocket connect failed")), { once: true });
      });

      const started = performance.now();
      // 这里用永不 settle 的 promise 代表 SDK close() 等不到 disconnected 的
      // 可观察状态；同时验证 ServerCloseBoundedWebSocket 已调用 terminate。
      const outcome = await closeSurrealBounded({
        close: () => {
          socket.close();
          return new Promise<never>(() => {});
        },
      }, 100);

      expect(outcome).toBe("timeout");
      expect(terminateCalls).toBe(1);
      expect(performance.now() - started).toBeLessThan(250);
    } finally {
      server.stop(true);
    }
  });
});
