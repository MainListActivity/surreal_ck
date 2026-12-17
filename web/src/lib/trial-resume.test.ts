import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { trialJobId, trialStorage } from "./trial-resume";

function memory(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    getItem: k => values.get(k) ?? null,
    setItem: (k,v) => { values.set(k,v); },
    removeItem: k => { values.delete(k); },
    key: i => [...values.keys()][i] ?? null,
    clear: () => values.clear(),
  };
}
test("关闭标签页后同账号恢复原申请和任务，不跨账号复用", () => {
  const local = memory();
  const a = trialStorage("a", local, memory());
  a.setItem("request", "same-key");
  a.setItem("job", "same-job");
  const reopened = trialStorage("a", local, memory());
  expect(reopened.getItem("request")).toBe("same-key");
  expect(reopened.getItem("job")).toBe("same-job");
  expect(trialStorage("b", local, memory()).getItem("request")).toBeNull();
  reopened.removeItem("request");
  expect(a.getItem("request")).toBeNull();
});

test("登记响应丢失后仍能定位服务端任务", async () => {
  const key = crypto.randomUUID();
  expect(await trialJobId("account",key)).toBe(createHash("sha256").update(JSON.stringify(["account",key])).digest("hex"));
});
