import { expect, test } from "bun:test";
import { bisectBatch, TemplatePacing } from "./template-pacing";

test("以实测 DDL 速度规划十秒预算，立即收紧、逐渐放宽，备份中途启动也能收紧", () => {
  const pace = new TemplatePacing(false);
  expect(pace.budget(false)).toBeLessThan(100);
  expect(pace.budget(true)).toBeLessThan(40);
  pace.observe(142, 36400);
  const slow = pace.budget(false);
  expect(pace.estimate(slow)).toBeLessThanOrEqual(10000);
  expect(pace.estimate(slow + 1)).toBeGreaterThan(10000);
  pace.observe(30, 300);
  expect(pace.budget(false)).toBeGreaterThan(slow);
  expect(pace.budget(false)).toBeLessThan(100);
  expect(pace.budget(true)).toBeLessThanOrEqual(slow);
});

test("折半锁定两个右边界，子批可再次拆分，单迁移不得原样循环", () => {
  const ends = new Set<number>();
  expect(bisectBatch(4, 11, ends)).toBe(true);
  expect(bisectBatch(4, 7, ends)).toBe(true);
  expect(bisectBatch(4, 5, ends)).toBe(false);
  expect([...ends].sort((a,b) => a-b)).toEqual([5, 7, 11]);
});
