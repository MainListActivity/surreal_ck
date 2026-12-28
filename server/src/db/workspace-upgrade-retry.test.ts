import { expect, test } from "bun:test";
import { startWorkspaceUpgradeRetry } from "./workspace-upgrade-retry";

test("每 10 分钟重试，连续失败放缓到 1 小时，恢复或没有待处理时回到 10 分钟，停止后不再排队", async () => {
  const delays: number[] = [];
  let next!: () => void;
  const outcomes: Array<string[] | Error | undefined> = [["ws_a"], ["ws_a"], new Error("offline"), ["ws_a"], [], undefined];
  const loop = startWorkspaceUpgradeRetry({
    run: async () => {
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome && { total: 1, migrated: [], held: outcome };
    },
    schedule: (callback, delay) => { delays.push(delay / 60_000); next = callback; return () => undefined; },
  });
  while (outcomes.length > 0) { next(); await Bun.sleep(0); }
  expect(delays).toEqual([10, 20, 40, 60, 60, 10, 10]);
  next();
  await loop.stop();
  expect(delays).toHaveLength(7);
});
