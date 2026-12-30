import { expect, test } from "bun:test";
import { paperTime } from "./paper-time";

test("paper records display one instant on the user's local calendar day", () => {
  const instant = "2026-12-29T00:05:00Z";
  expect(paperTime(instant, "en", "America/Phoenix")).toContain("Dec 28");
  expect(paperTime(instant, "zh", "Asia/Shanghai")).toContain("29日");
  expect(paperTime(null,"zh")).toBe("—");
});
