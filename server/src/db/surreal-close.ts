import {
  QueryError, Surreal, WebSocketEngine, createRemoteEngines,
  type BoundQuery, type Engines, type QueryChunk, type RequestOptions, type RpcRequest, type Session, type Uuid,
} from "surrealdb";

export class RootDrainActivity {
  private active = 0;
  private idle: (() => void) | undefined;

  borrow(): () => void {
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.active === 0) this.idle?.();
    };
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const release = this.borrow();
    try {
      return await operation();
    } finally {
      release();
    }
  }

  waitForIdle(): Promise<void> {
    return this.active === 0 ? Promise.resolve() : new Promise(resolve => { this.idle = resolve; });
  }
}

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

  #localCloseRequested = false;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(url: string | URL, options?: Bun.WebSocketOptions);
  constructor(url: string | URL, protocols?: string | string[]);
  constructor(url: string | URL, options?: Bun.WebSocketOptions | string | string[]) {
    super(url, options as Bun.WebSocketOptions);
    this.addEventListener("close", ({ code, wasClean }) => {
      this.#clearCloseTimer();
      // 对端原因可能包含业务数据。仅记录协议元数据，忽略本端正常收尾。
      if (this.#localCloseRequested && wasClean && (code === 1000 || code === 1005)) return;
      console.warn("[surrealdb] websocket closed", {
        code, wasClean, localCloseRequested: this.#localCloseRequested,
      });
    });
  }

  override close(code?: number, reason?: string): void {
    if (this.readyState === ServerCloseBoundedWebSocket.OPEN || this.readyState === ServerCloseBoundedWebSocket.CLOSING) {
      this.#armCloseTimer();
    }
    this.#localCloseRequested = true;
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

/**
 * 提交失败时，数据库把真正原因写在 COMMIT 的结果里，其余语句都是「未执行」；
 * SDK 只抛出第一条。把原因挂到那条错误的 cause 上，类型和文字保持不变。
 */
export async function* withCommitCause<T>(chunks: AsyncIterable<QueryChunk<T>>): AsyncGenerator<QueryChunk<T>> {
  let first: Error | undefined;
  for await (const chunk of chunks) {
    const error = chunk.error;
    if (error instanceof QueryError && error.isNotExecuted) {
      if (first && first.cause === undefined && error.message.startsWith("Cannot COMMIT: ")) {
        Object.defineProperty(first, "cause", { value: error, configurable: true });
      }
      first ??= error;
    }
    yield chunk;
  }
}

class CommitCauseEngine extends WebSocketEngine {
  override query<T>(
    query: BoundQuery, session: Session, txn?: Uuid, options?: RequestOptions,
  ): AsyncIterable<QueryChunk<T>> {
    return withCommitCause(super.query<T>(query, session, txn, options));
  }
}

/** Bun origin 默认连接工厂：所有生产 SDK 连接都带底层 socket 终止兜底。 */
export function createServerSurreal(activity?: RootDrainActivity): Surreal {
  let engines: Engines = {
    ...createRemoteEngines(), ws: ctx => new CommitCauseEngine(ctx), wss: ctx => new CommitCauseEngine(ctx),
  };
  if (activity) {
    const drain = activity;
    class DrainableEngine extends CommitCauseEngine {
      override send<M extends string, P extends unknown[] | undefined, R>(
        request: RpcRequest<M, P>, options?: RequestOptions,
      ): Promise<R> {
        return drain.run(() => super.send<M, P, R>(request, options));
      }

      override query<T>(
        query: BoundQuery, session: Session, txn?: Uuid, options?: RequestOptions,
      ): AsyncIterable<QueryChunk<T>> {
        const chunks = super.query<T>(query, session, txn, options);
        return {
          [Symbol.asyncIterator]() {
            const iterator = chunks[Symbol.asyncIterator]();
            let release: (() => void) | undefined;
            return {
              async next() {
                release ??= drain.borrow();
                try {
                  const result = await iterator.next();
                  if (result.done) release();
                  return result;
                } catch (error) {
                  release();
                  throw error;
                }
              },
              async return() {
                try {
                  return await iterator.return?.() ?? { done: true, value: undefined };
                } finally {
                  release?.();
                }
              },
            };
          },
        };
      }
    }
    engines = { ...engines, ws: ctx => new DrainableEngine(ctx), wss: ctx => new DrainableEngine(ctx) };
  }
  return new Surreal({ websocketImpl: ServerCloseBoundedWebSocket, engines });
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
