import { expect, mock, test } from "bun:test";
import type { SurrealSession } from "surrealdb";
import { HostedTranscriptionQuota } from "./hosted-transcription-quota";

test("无托管套餐来源时，转录额度在 60 秒内只查询一次", async () => {
  const query = mock(() => ({ collect: async () => [undefined, undefined] }) as ReturnType<SurrealSession["query"]>);
  let now = Date.parse("2026-01-01T00:00:00Z");
  const quota = new HostedTranscriptionQuota("ws_fixture", async () => ({ query }), () => new Date(now));

  expect(await quota.take(1)).toBe(true);
  now += 5_000;
  expect(await quota.take(1)).toBe(true);
  now += 54_999;
  expect(await quota.take(1)).toBe(true);
  expect(query).toHaveBeenCalledTimes(1);

  now += 1;
  expect(await quota.take(1)).toBe(true);
  expect(query).toHaveBeenCalledTimes(2);
});
