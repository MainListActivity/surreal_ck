import { expect, mock, test } from "bun:test";
import type { SurrealSession } from "surrealdb";
import { HostedTranscriptionQuota } from "./hosted-transcription-quota";

test("旧路径不缓存；同一连接发现托管历史后查库失败不再放行", async () => {
  let result: unknown[] | Error = [undefined, undefined, false];
  const query = mock(() => ({ collect: async () => {
    if (result instanceof Error) throw result;
    return result;
  } }) as ReturnType<SurrealSession["query"]>);
  const quota = new HostedTranscriptionQuota("ws_fixture", async () => ({ query }));

  expect(await quota.take(1)).toBe(true);
  result = [undefined, undefined, true];
  expect(await quota.take(1)).toBe(false);
  result = new Error("fixture database outage");
  await expect(quota.take(1)).rejects.toMatchObject({ allowLegacy: false });
  expect(query).toHaveBeenCalledTimes(3);
});
