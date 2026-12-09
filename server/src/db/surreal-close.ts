import { Surreal } from "surrealdb";

/**
 * Bun origin 生产连接的关闭保护。
 *
 * surrealdb.js 2.2.2 的 close() 会等待 socket close 事件驱动的 disconnected；
 * 对端不完成 WebSocket close handshake 时该等待没有上界。这里先走标准 close，
 * 给对端一个短宽限，再调用 Bun 的 terminate() 释放底层 socket。浏览器没有
 * 可依赖的 terminate()，因此本类只用于 Bun origin，不进入 web 包。
 */
export class ServerCloseBoundedWebSocket extends WebSocket {
  static closeGraceMs = 250;

  #closeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(url: string | URL, options?: Bun.WebSocketOptions);
  constructor(url: string | URL, protocols?: string | string[]);
  constructor(url: string | URL, options?: Bun.WebSocketOptions | string | string[]) {
    super(url, options as Bun.WebSocketOptions);
    this.addEventListener("close", () => this.#clearCloseTimer());
  }

  override close(code?: number, reason?: string): void {
    if (this.readyState === ServerCloseBoundedWebSocket.OPEN || this.readyState === ServerCloseBoundedWebSocket.CLOSING) {
      this.#armCloseTimer();
    }
    super.close(code, reason);
  }

  #armCloseTimer(): void {
    if (this.#closeTimer !== undefined) return;
    this.#closeTimer = setTimeout(() => {
      this.#closeTimer = undefined;
      if (this.readyState === ServerCloseBoundedWebSocket.CLOSED) return;
      (this as ServerCloseBoundedWebSocket & { terminate?: () => void }).terminate?.();
    }, (this.constructor as typeof ServerCloseBoundedWebSocket).closeGraceMs);
  }

  #clearCloseTimer(): void {
    if (this.#closeTimer === undefined) return;
    clearTimeout(this.#closeTimer);
    this.#closeTimer = undefined;
  }
}

/** Bun origin 默认连接工厂：所有生产 SDK 连接都带底层 socket 终止兜底。 */
export function createServerSurreal(): Surreal {
  return new Surreal({ websocketImpl: ServerCloseBoundedWebSocket });
}

export type BoundedCloseOutcome = "closed" | "timeout";

/**
 * 逻辑关闭上界：即使 terminate 后 SDK 仍不发布 disconnected（或调用的是测试
 * 桩/已包装连接），调用方也在 timeoutMs 内放弃等待并释放引用。close 错误按
 * 清理失败吞掉；关闭失败不应覆盖原业务结果。
 */
export async function closeSurrealBounded(
  connection: { close(): Promise<unknown> },
  timeoutMs = 1_000,
): Promise<BoundedCloseOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const closing = Promise.resolve()
      .then(() => connection.close())
      .then(
        (): BoundedCloseOutcome => "closed",
        (): BoundedCloseOutcome => "closed",
      );
    const timeout = new Promise<BoundedCloseOutcome>((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    return await Promise.race([closing, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
