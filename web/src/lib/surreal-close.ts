/**
 * 浏览器 SDK close() 的逻辑上界。
 *
 * 浏览器 WebSocket 没有可依赖的 terminate()，不能像 Bun origin 一样强制释放
 * 底层 socket；能做的生产处置是照常发起 close、给 close handshake 一个短
 * 宽限，超时后放弃等待并释放应用侧引用。迟到的 SDK promise 已挂 rejection
 * 处理，不会产生 unhandled rejection。
 */
export async function closeSurrealBounded(
  connection: { close(): Promise<unknown> },
  timeoutMs = 1_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Start the SDK close before yielding. The upper bound applies only to
    // observing the peer's acknowledgement, not to starting local retirement.
    let pending: Promise<unknown>;
    try { pending = connection.close(); }
    catch { return; }
    const closing = Promise.resolve(pending).then(() => undefined, () => undefined);
    await Promise.race([
      closing,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
