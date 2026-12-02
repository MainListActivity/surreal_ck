import { expect, test } from "bun:test";
import { formatGridNumber } from "./number-display";

test("数字和小数加千分位，保留小数位", () => {
  expect(formatGridNumber(2800000)).toBe("2,800,000");
  expect(formatGridNumber("1200000.5")).toBe("1,200,000.5");
  expect(formatGridNumber(0)).toBe("0");
  expect(formatGridNumber(-36000)).toBe("-36,000");
});

test("无法解析或超出安全精度时原样返回", () => {
  expect(formatGridNumber("约 30 万")).toBe("约 30 万");
  expect(formatGridNumber("123456789012345678901")).toBe("123456789012345678901");
});
