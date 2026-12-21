import { expect, test } from "bun:test";
import { backupActive, backupStatus, backupProbe, inventoryReporter } from "./backup-activity";

test("只探测正式备份运行目录，读失败不误判空闲", () => {
  expect(backupStatus(() => { throw new Error("EACCES"); })).toBeUndefined();
  expect(backupStatus(() => true)).toBeTrue();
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

test("只在备份状态切换时记录，权限错误不会谎报备份结束", () => {
  const events: boolean[] = [];
  const states = [false, true, true, null, true, false, false];
  const check = backupProbe(() => {
    const value = states.shift();
    if (value == null) throw new Error("EACCES");
    return value;
  }, active => events.push(active));
  expect(Array.from({ length: states.length }, () => backupActive(check))).toEqual([false, true, true, true, true, false, false]);
  expect(events).toEqual([true, false]);
});
