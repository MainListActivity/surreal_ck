import { describe, expect, test } from "bun:test";
import { closeSurrealBounded, ServerCloseBoundedWebSocket } from "./surreal-close";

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
    const lines: unknown[][] = [];
    const warn = console.warn;
    try {
      console.warn = (...args: unknown[]) => { lines.push(args); };
      const socket = new ServerCloseBoundedWebSocket(`ws://127.0.0.1:${server.port}/private`);
      await new Promise<void>(resolve => socket.addEventListener("close", () => resolve()));
      expect(lines).toEqual([["[surrealdb] websocket closed", {
        code: 4101, wasClean: expect.any(Boolean), localCloseRequested: false,
      }]]);
    } finally {
      console.warn = warn;
      server.stop(true);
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
