import { expect, test } from "bun:test";
import { transcriptToText } from "./transcript-text";

test("文字记录按本地时间逐行输出并注明 AI 生成", () => {
  const text = transcriptToText([
    { seq: 1, speaker: "主持人", text: "现在开始。", at: Date.parse("2026-12-01T02:03:04Z") },
    { seq: 2, speaker: "债权人甲", text: "我有异议。", at: Date.parse("2026-12-01T02:03:10Z") },
  ]);
  expect(text).toContain("AI 生成，仅供参考");
  expect(text).toContain(`[${new Date("2026-12-01T02:03:04Z").toLocaleTimeString("zh-CN", { hour12: false })}] 主持人：现在开始。`);
  expect(text).toContain(`[${new Date("2026-12-01T02:03:10Z").toLocaleTimeString("zh-CN", { hour12: false })}] 债权人甲：我有异议。`);
});
