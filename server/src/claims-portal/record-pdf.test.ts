import { expect, spyOn, test } from "bun:test";
import PDFDocument from "pdfkit";
import type { ClaimPortalSubmission } from "@surreal-ck/shared/claims-portal";
import { renderClaimRecordPdf } from "./record-pdf";

const emptyRecord = {
  attachments: [], supplements: [], decisions: [], progress: { stage: "submitted", events: [] }, objections: [], transfers: [],
} satisfies Parameters<typeof renderClaimRecordPdf>[0];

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
    const pdf = await renderClaimRecordPdf(emptyRecord, submission, "测试案件");
    const line = `申报编号：CLM-${number}`;
    const index = drawText.mock.calls.findIndex(([text]) => text === line);
    expect(drawText.mock.calls[index]).toEqual([line, { lineBreak: false }]);
    expect(drawText.mock.calls[index + 1]?.[0]).toBe("工作区/案件名称：测试案件");
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  } finally {
    drawText.mockRestore();
  }
});

test("回执绘制担保标签、逐笔计息、第 56 条审查费、转让溯源及本人异议", async () => {
  const submission: ClaimPortalSubmission = {
    id: "claim_submission:collateral",
    rosterId: null,
    identityCode: "PDF-COLLATERAL",
    claimItems: [{
      title: "设备抵押借款",
      nature: "secured",
      principal: 500,
      fixed_interest: null,
      penalty: null,
      priority_claim: null,
      collateral_tag: "plant-3",
      note: null,
      interest_start: "2025-01-01",
      interest_end: "2025-02-01",
      annual_rate: 0.05,
    }],
    principal: 500,
    fixedInterest: null,
    rateSegments: null,
    interestStart: null,
    interestEnd: null,
    interestMethod: null,
    penalty: null,
    statement: null,
    status: "submitted",
    portalStage: "submitted",
    isLateSupplement: true,
    supplementFeeStatus: "waived",
    supplementFeeNote: "经核对免收",
    submittedAt: null,
    createdAt: null,
    updatedAt: null,
  };
  const drawTable = spyOn(PDFDocument.prototype, "table");
  const drawText = spyOn(PDFDocument.prototype, "text");
  try {
    const pdf = await renderClaimRecordPdf({
      ...emptyRecord,
      transfers: [{ originalCreditorName: "原债权人甲", transfereeName: "受让人乙", transferAmount: 500,
        noticeDate: "2025-03-01", note: "全部债权转让" }],
      objections: [
        { id: "claim_objection:⟨own-1⟩", targetSubmissionId: submission.id!, kind: "self", submittedByMe: true,
          grounds: "合同金额有误", requestedAmount: 600, status: "litigation_pending", managerReply: "已书面复核",
          lawsuitCaseNo: "（2025）确权 1 号", createdAt: "2025-03-05T02:00:00Z", repliedAt: "2025-03-06T02:00:00Z" },
        { id: "claim_objection:incoming", receiptNo: "OBJ-incoming", targetSubmissionId: submission.id!, kind: "cross_creditor",
          submittedByMe: false, grounds: null, requestedAmount: 450, status: "upheld", managerReply: "维持原结论",
          lawsuitCaseNo: null, createdAt: "2025-03-01T02:00:00Z", repliedAt: null },
      ],
    }, submission, "测试案件");
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    const firstTable = drawTable.mock.calls[0]?.[0] as { data?: unknown[][] } | undefined;
    expect(firstTable?.data?.[1]?.[5]).toBe("担保物：plant-3");
    const lines = drawText.mock.calls.map(([line]) => line);
    expect(lines).toEqual(expect.arrayContaining([
      "第 1 笔计息：起息日 2025-01-01 · 止息日（不含）2025-02-01 · 年利率 5%",
      "逾期补充申报（第 56 条） · 审查费状态：免收", "经核对免收",
      "债权转让溯源记录", "受让自 原债权人甲 · 受让人 受让人乙", "通知日期 2025-03-01 · 转让金额 500.00 元", "备注：全部债权转让",
      "OBJ-own-1 · 本人提出 · 确权诉讼中",
      "争议请求金额：600.00 元", "异议书面理由：合同金额有误", "关联诉讼案号：（2025）确权 1 号", "管理人回复：已书面复核",
      "复核时间：2025-03-06 10:00:00 (UTC+8)",
    ]));
    expect(lines.some((line) => String(line).includes("OBJ-incoming"))).toBe(false);
  } finally {
    drawText.mockRestore();
    drawTable.mockRestore();
  }
});
