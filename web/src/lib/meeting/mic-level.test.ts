import { expect, test } from "bun:test";
import { micLevel } from "./mic-level";

test("麦克风音量：静音为 0，正常说话落在中段，过载截断为 1", () => {
  expect(micLevel(new Float32Array(0))).toBe(0);
  expect(micLevel(new Float32Array(512))).toBe(0);
  const speech = Float32Array.from({ length: 512 }, (_, i) => 0.08 * Math.sin(i / 5));
  expect(micLevel(speech)).toBeGreaterThan(0.2);
  expect(micLevel(speech)).toBeLessThan(0.8);
  expect(micLevel(new Float32Array(512).fill(0.9))).toBe(1);
});
