import { expect, spyOn, test } from "bun:test";
import PDFDocument from "pdfkit";
import { renderVoteReceipt } from "./roster-receipt-pdf";

test("留存但不计票的个人 PDF 两种语言展示说明，并保留输入内容", async () => {
  const record = {
    receiptNo: "VOT-123456789012", name: "示例姓名", title: "议题原文", version: "fixture-v1",
    at: "2026-12-07T02:17:19.000Z", deadline: "2026-12-07T03:00:00.000Z",
    revision: 1, option: "reject", label: "反对原文", note: "本人保留意见", exclusion: "secured_only",
    closed: false, archivedCounted: undefined, correctedAt: null,
    voterStanding: { threshold: "special", basis: "secured_only", votingWeight: 0, groupSummary: {} },
  } satisfies Parameters<typeof renderVoteReceipt>[0];
  const drawText = spyOn(PDFDocument.prototype, "text");
  try {
    for (const [language, title, exclusion, date] of [
      ["zh", "会议表决个人回执", "本票不计入有效票", "提交时间（北京时间）：2026-12-07 10:17:19"],
      ["en", "Personal meeting ballot receipt", "Article 59(3) excludes this ballot", "Submitted (Beijing time): 2026-12-07 10:17:19"],
    ] as const) {
      drawText.mockClear();
      expect((await renderVoteReceipt(record, language)).subarray(0, 5).toString()).toBe("%PDF-");
      const written = drawText.mock.calls.map(([value]) => String(value));
      expect(written).toContain(title);
      expect(written).toContain(date);
      expect(written.join("\n")).toContain(exclusion);
      expect(written.join("\n")).toContain(language === "en" ? "current voting basis" : "当前口径");
      for (const original of [record.receiptNo, record.name, record.title, record.label, record.note]) {
        expect(written.join("\n")).toContain(original);
      }
      expect(written.join("\n")).not.toMatch(/已更正|corrected/u);
      drawText.mockClear();
      await renderVoteReceipt({ ...record, closed: true, archivedCounted: true, correctedAt: "2026-12-24T18:00:00.000Z" }, language);
      expect(drawText.mock.calls.map(([value]) => String(value))).toContain(language === "zh"
        ? "结果已更正，更正时间（北京时间）：2026-12-25 02:00:00" : "Result corrected at (Beijing time): 2026-12-25 02:00:00");
    }
  } finally { drawText.mockRestore(); }
});
