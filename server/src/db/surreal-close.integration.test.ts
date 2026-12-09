import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { Surreal } from "surrealdb";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { closeSurrealBounded, ServerCloseBoundedWebSocket } from "./surreal-close";

const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;

test("真实 fork：SDK 等不到 close/disconnected 时生产关闭路径有界并终止 socket", async () => {
  const fork = startMemorySurrealFork(binary);
  await fork.ready();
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
      // 对端不完成 close handshake 的最坏可观察形态：SDK 永远收不到 close。
      if (type === "close") return;
      super.addEventListener(type, listener, options);
    }

    override terminate(): void {
      terminateCalls += 1;
      this.#forceClosing = false;
      (WebSocket.prototype as unknown as { terminate?: () => void }).terminate?.call(this);
    }
  }

  const db = new Surreal({ websocketImpl: HangingCloseSocket });
  try {
    await db.connect(fork.url, { authentication: fork.authentication, reconnect: false });
    const started = performance.now();
    const outcome = await closeSurrealBounded(db, 150);
    expect(outcome).toBe("timeout");
    expect(terminateCalls).toBe(1);
    expect(performance.now() - started).toBeLessThan(400);
  } finally {
    await fork.close();
  }
});
