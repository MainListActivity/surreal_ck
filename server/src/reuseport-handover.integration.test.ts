import { describe, expect, test } from "bun:test";

// 同端口交接（SO_REUSEPORT）的行为契约——发布零停机的内核机制依赖，不依赖 db。
// 锁三件事：两进程可同绑端口；内核把新连接分给两个进程；一方 stop() 停 listen 后
// 新连接全部转给存活方、零失败。若某平台/Bun 版本破坏任一性质，发布脚本同端口
// 模式的正确性前提即不成立，必须在此红灯。

const PORT = 18887;

type Server = ReturnType<typeof Bun.serve>;

function serveLabel(label: string): Server {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    reusePort: true,
    fetch: () => new Response(label),
  });
}

async function hit(): Promise<string> {
  // connection close 禁 keep-alive 复用：测量的是内核对新连接的分发，
  // 已建连按设计留在原进程自然排空，不属于这里的判定对象。
  const res = await fetch(`http://127.0.0.1:${PORT}/`, {
    signal: AbortSignal.timeout(2000),
    headers: { connection: "close" },
  });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.text();
}

describe("reusePort handover", () => {
  test("两进程同绑端口且内核分流；一方停 listen 后新连接全转存活方零失败", async () => {
    const a = serveLabel("A");
    const b = serveLabel("B");
    try {
      // 并发打散连发，两端都应被分到（内核流分发，单连接哈希到单一 socket）。
      const first = await Promise.all(Array.from({ length: 60 }, () => hit()));
      const labels = new Set(first);
      expect(labels.has("A")).toBe(true);
      expect(labels.has("B")).toBe(true);

      // A 停 listen（模拟排空开始）：连接全转 B，零失败。
      a.stop();
      const second = await Promise.all(Array.from({ length: 60 }, () => hit()));
      expect(new Set(second)).toEqual(new Set(["B"]));
    } finally {
      a.stop(true);
      b.stop(true);
    }
  }, 15000);
});
