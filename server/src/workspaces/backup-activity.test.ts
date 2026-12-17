import { expect, test } from "bun:test";
import { backupActive, inventoryReporter } from "./backup-activity";

test("只探测正式备份运行目录，读失败不误判空闲", () => {
  expect(backupActive(p => p === "/run/surreal-ck-backup")).toBe(true);
  expect(backupActive(p => p === "/run/surreal-ck-backup-measure")).toBe(false);
  expect(backupActive(() => false)).toBe(false);
  expect(backupActive(() => { throw new Error("EACCES"); })).toBe(true);
});

test("库存首次、数量变化和每十五分钟心跳才记录", () => {
  let clock = 0;
  const counts: number[] = [];
  const report = inventoryReporter(n => counts.push(n), () => clock);
  report(3);
  for (clock = 15000; clock <= 900000; clock += 15000) report(3);
  report(2); report(2); report(0); report(0);
  expect(counts).toEqual([3, 3, 2, 0]);
});
