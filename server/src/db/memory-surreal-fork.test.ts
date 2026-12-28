import { expect, test } from "bun:test";
import { pickForkPort } from "../../test/memory-surreal-fork";

test("测试数据库的端口取在系统自动分配范围之外，并跳过已占用的端口", () => {
  const first = pickForkPort(() => 0);
  const held = Bun.listen({ hostname: "127.0.0.1", port: first, socket: { data() {} } });
  try {
    const next = pickForkPort(() => 0);
    expect(next).toBeGreaterThan(first);
    // Linux 自动分配从 32768 起，macOS 从 49152 起。
    expect(next).toBeLessThan(32_768);
  } finally {
    held.stop(true);
  }
});
