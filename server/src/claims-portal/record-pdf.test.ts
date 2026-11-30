import { expect, spyOn, test } from "bun:test";
import PDFDocument from "pdfkit";
import type { ClaimPortalSubmission } from "@surreal-ck/shared/claims-portal";
import { renderClaimRecordPdf } from "./record-pdf";

test("回执将长申报编号作为一行绘制，并紧接下一项信息", async () => {
  const number = "W".repeat(80);
  const submission: ClaimPortalSubmission = {
    id: `claim_submission:${number}`,
    rosterId: null,
    identityCode: "PDF-FIXTURE",
    claimItems: null,
    principal: 100,
    fixedInterest: null,
    rateSegments: null,
    interestStart: null,
    interestEnd: null,
    interestMethod: null,
    penalty: null,
    statement: null,
    status: "submitted",
    portalStage: "submitted",
    submittedAt: null,
    createdAt: null,
    updatedAt: null,
  };
  const drawText = spyOn(PDFDocument.prototype, "text");
  try {
    const pdf = await renderClaimRecordPdf({
      submission, attachments: [], supplements: [], decisions: [], progress: { stage: "submitted", events: [] },
    }, submission, "测试案件");
    const line = `申报编号：CLM-${number}`;
    const index = drawText.mock.calls.findIndex(([text]) => text === line);
    expect(drawText.mock.calls[index]).toEqual([line, { lineBreak: false }]);
    expect(drawText.mock.calls[index + 1]?.[0]).toBe("工作区/案件名称：测试案件");
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  } finally {
    drawText.mockRestore();
  }
});
