/**
 * 流式连接的停机关闭注册表：SIGTERM 关停时主动以 1012（service restart）关闭
 * 所有存活流式 WS，让客户端立即重连（发布期间落到桥接/新进程），而不是
 * 挂到 drain 超时后被强制断开（1006，客户端只能按普通退避等待）。
 *
 * 模块级注册表：各流路由在 onOpen 注册、onClose 反注册；startup 的 shutdown
 * 在排空 HTTP 之前调用 closeStreamsForRestart()。
 */

type CloseFn = (code: number, reason: string) => void;

const active = new Set<CloseFn>();

export const STREAM_RESTART_CLOSE_CODE = 1012;
export const STREAM_RESTART_CLOSE_REASON = "service-restart";

export function registerStreamClose(close: CloseFn): () => void {
  active.add(close);
  return () => {
    active.delete(close);
  };
}

export function closeStreamsForRestart(): number {
  let closed = 0;
  for (const close of active) {
    try {
      close(STREAM_RESTART_CLOSE_CODE, STREAM_RESTART_CLOSE_REASON);
      closed += 1;
    } catch {
      // 单个连接关闭失败不阻塞其余连接。
    }
  }
  return closed;
}

/** 测试用：当前存活注册数。 */
export function activeStreamCloseCount(): number {
  return active.size;
}
