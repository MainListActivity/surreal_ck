/**
 * Bun 集成测试专用 WebSocket：官方 SurrealDB SDK 的 close() 会等待服务端
 * close frame 后的 disconnected 事件；共享内存 fork 在高并发 CI 中偶尔不能
 * 及时完成握手，afterEach 因此被默认 hook timeout 杀掉。这里先走正常 close，
 * 给对端一个短宽限，再用 Bun 的 terminate() 强制释放底层 socket，保证测试
 * 连接确定关闭。只用于测试；浏览器生产连接仍使用原生 close 生命周期。
 */
export class CloseBoundedWebSocket extends WebSocket {
  static closeGraceMs = 250;

  #closeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    this.addEventListener("close", () => this.#clearCloseTimer());
  }

  override close(code?: number, reason?: string): void {
    if (this.readyState === CloseBoundedWebSocket.OPEN || this.readyState === CloseBoundedWebSocket.CLOSING) {
      this.#armCloseTimer();
    }
    super.close(code, reason);
  }

  #armCloseTimer(): void {
    if (this.#closeTimer !== undefined) return;
    this.#closeTimer = setTimeout(() => {
      this.#closeTimer = undefined;
      if (this.readyState === CloseBoundedWebSocket.CLOSED) return;
      (this as CloseBoundedWebSocket & { terminate?: () => void }).terminate?.();
    }, CloseBoundedWebSocket.closeGraceMs);
  }

  #clearCloseTimer(): void {
    if (this.#closeTimer === undefined) return;
    clearTimeout(this.#closeTimer);
    this.#closeTimer = undefined;
  }
}
