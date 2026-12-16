export function websocketProbe<T>(base: URL, path: string, headers?: Record<string, string>) {
  const url = new URL(path, base);
  url.protocol = "ws:";
  const socket = new WebSocket(url, { headers });
  const frames: T[] = [];
  let closeFrame: { code: number; reason: string } | undefined;
  socket.addEventListener("message", ({ data }) => {
    if (typeof data === "string") frames.push(JSON.parse(data) as T);
  });
  socket.addEventListener("close", ({ code, reason }) => { closeFrame = { code, reason }; }, { once: true });

  // 测试用有界等待允许断言多个连接的投递顺序和未投递情况。
  async function wait<R>(read: () => R | undefined, timeout = 2_500): Promise<R> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = read();
      if (value !== undefined) return value;
      await Bun.sleep(10);
    }
    throw new Error("未在预期时间内收到 WebSocket 消息或关闭帧");
  }
  return {
    socket, frames,
    next: (index: number, timeout?: number) => wait(() => frames[index], timeout),
    closed: () => wait(() => closeFrame?.code),
    closeFrame: () => wait(() => closeFrame),
  };
}
