import { expect, test } from "@playwright/test";
import { withinMaximums } from "../meeting/thresholds";

test("会议指标复算识别边界、超标、样本缺失与非数值，不访问账号", () => {
  expect(withinMaximums("0,2000", 2, 2000)).toBe(true);
  for (const invalid of ["0,2001", "2000", "", "0,-1", "0,NaN", "0,1.5", "0,0,0"]) {
    expect(withinMaximums(invalid, 2, 2000)).toBe(false);
  }
});
