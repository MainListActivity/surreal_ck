import { expect, test } from "bun:test";
import { pendingRun, pendingRunKey } from "./ai-pending";

test("首次进入仅为当前工作区的未完成会话提前挂载 AI 抽屉", () => {
  const storage = { getItem: (key: string) => key === "sck.ai.pending:one" ? "run-1" : null };
  expect(pendingRunKey("one")).toBe("sck.ai.pending:one");
  expect(pendingRun("one", storage)).toBe("run-1");
  expect(pendingRun("two", storage)).toBeNull();
  expect(pendingRun("one")).toBeNull();
  expect(pendingRun("one", { getItem() { throw new Error("storage disabled"); } })).toBeNull();
});
