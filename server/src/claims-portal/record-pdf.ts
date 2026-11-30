import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import {
  CLAIM_ATTACHMENT_LABELS,
  CLAIM_NATURE_LABELS,
  CLAIM_PROGRESS_EVENT_LABELS,
  formatClaimPortalTime,
  type ClaimPortalSubmission,
} from "@surreal-ck/shared/claims-portal";
import type { ClaimsPortalService } from "./service";

type PortalRecord = Awaited<ReturnType<ClaimsPortalService["getSubmission"]>>;

const fontPath = fileURLToPath(new URL(
  "../fonts/NotoSansHans-Regular.otf",
  import.meta.resolve("@embedpdf/fonts-sc"),
));

function value(input: number | string | null): string {
  return typeof input === "number" ? input.toFixed(2) : input || "—";
}

function time(input: string | null): string {
  return input ? `${formatClaimPortalTime(input)} (UTC+8)` : "—";
}

function renderClaimItems(document: PDFKit.PDFDocument, submission: ClaimPortalSubmission): void {
  const items = submission.claimItems?.length ? submission.claimItems : [{
    title: "原申报",
    nature: null,
    principal: submission.principal,
    fixed_interest: submission.fixedInterest,
    penalty: submission.penalty,
    priority_claim: null,
    note: null,
  }];
  document.moveDown().fontSize(14).text("债权明细（元）").fontSize(10);
  const contentWidth = document.page.width - document.page.margins.left - document.page.margins.right;
  const widths = [104, 88, 62, 62, 74];
  widths.push(contentWidth - widths.reduce((sum, width) => sum + width, 0));
  const details: string[] = [];
  const rows = items.map((item, index) => {
    const label = `第 ${index + 1} 笔`;
    const title = value(item.title);
    const priority = value(item.priority_claim);
    // 表格中的长文本转到表后，交由 PDFKit 正文自动分页。
    const titleFits = document.heightOfString(title, { width: widths[0] - 12 }) <= 100;
    const priorityFits = document.heightOfString(priority, { width: widths[5] - 12 }) <= 100;
    if (!titleFits) details.push(`${label}名称：${title}`);
    if (!priorityFits) details.push(`${label}担保/优先权主张：${priority}`);
    if (item.note) details.push(`${label}备注：${item.note}`);
    return [
      titleFits ? title : `${label}（见表后）`,
      item.nature ? CLAIM_NATURE_LABELS[item.nature] : "—",
      value(item.principal),
      value(item.fixed_interest),
      value(item.penalty),
      priorityFits ? priority : `${label}（见表后）`,
    ];
  });
  document.table({
    columnStyles: widths,
    defaultStyle: { padding: 6, border: 0.5, borderColor: "#94a3b8" },
    data: [
      ["债权名称", "债权性质", "本金", "固定利息", "违约金/费用", "担保/优先权主张"]
        .map((text) => ({ text, type: "TH" as const, backgroundColor: "#eef2f6" })),
      ...rows,
    ],
  });
  for (const detail of details) document.moveDown(0.5).text(detail);
  document.fontSize(11);
}

export function renderClaimRecordPdf(record: PortalRecord, submission: ClaimPortalSubmission, workspaceName: string): Promise<Buffer> {
  const title = "债权申报回执与往来记录";
  const document = new PDFDocument({ size: "A4", margin: 44, info: { Title: title } });
  const result = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.once("end", () => resolve(Buffer.concat(chunks)));
    document.once("error", reject);
  });
  document.font(fontPath).fontSize(18).text(title).moveDown().fontSize(11);
  const number = submission.id?.replace(/^claim_submission:/u, "");
  const reference = `申报编号：${number ? `CLM-${number}` : "—"}`;
  const referenceX = document.x;
  const availableWidth = document.page.width - document.page.margins.right - referenceX;
  const referenceFontSize = Math.min(11, 11 * availableWidth / document.widthOfString(reference));
  document.fontSize(referenceFontSize).text(reference, { lineBreak: false });
  // 单行文本只移动横向光标，下一项从原左边距另起一行。
  document.x = referenceX;
  document.fontSize(11).moveDown();
  document.text(`工作区/案件名称：${workspaceName}`);
  document.text(`识别码：${value(submission.identityCode)}`);
  document.text(`首次提交时间：${time(submission.submittedAt)}`);
  document.text(`最近更新时间：${time(submission.updatedAt)}`);
  document.text(`申报本金：${value(submission.principal)}　固定利息：${value(submission.fixedInterest)}　违约金/费用：${value(submission.penalty)}`);
  if (submission.interestStart || submission.interestEnd) {
    document.text(`计息区间：${value(submission.interestStart?.slice(0, 10) ?? null)} 至 ${value(submission.interestEnd?.slice(0, 10) ?? null)}`);
  }
  if (submission.statement) document.text(`申报说明：${submission.statement}`);
  renderClaimItems(document, submission);

  document.moveDown().fontSize(14).text("已上传附件").fontSize(11);
  if (!record.attachments.length) document.text("暂无附件");
  for (const entry of record.attachments) {
    const label = entry.attachmentType ? CLAIM_ATTACHMENT_LABELS[entry.attachmentType] : CLAIM_ATTACHMENT_LABELS.other;
    document.text(`${label} · ${value(entry.fileName)} · ${time(entry.uploadedAt)}`);
  }
  if (record.progress.events.length) {
    document.moveDown().fontSize(14).text("申报进度").fontSize(11);
    for (const event of record.progress.events) {
      document.text(`${time(event.createdAt)} · ${CLAIM_PROGRESS_EVENT_LABELS[event.stage]} · ${event.actor}`);
    }
  }
  const attachments = new Map(record.attachments.map((entry) => [entry.id, entry.fileName]));
  if (record.supplements.length) {
    document.moveDown().fontSize(14).text("补正往来").fontSize(11);
    for (const entry of record.supplements) {
      const direction = entry.direction === "manager_request" ? "管理人要求" : "本人回复";
      document.text(`${time(entry.createdAt)} · ${direction}`);
      if (entry.dueAt) document.text(`补正截止：${time(entry.dueAt)}`);
      document.text(value(entry.body));
      if (entry.attachmentIds.length) {
        const names = entry.attachmentIds.map((id) => value(attachments.get(id) ?? null));
        document.text(`关联附件：${names.join("、")}`);
      }
      document.moveDown(0.5);
    }
  }
  if (record.decisions.length) {
    document.moveDown().fontSize(14).text("已发布审查结论").fontSize(11);
    for (const entry of record.decisions) {
      document.text(`第 ${entry.version} 版 · ${time(entry.publishedAt)}`);
      document.text(`确认本金：${value(entry.confirmedPrincipal)}　确认利息：${value(entry.confirmedInterest)}`);
      document.text(`确认违约金：${value(entry.confirmedPenalty)}　未确认金额：${value(entry.unconfirmedAmount)}`);
      document.text(`理由：${entry.reason}`).moveDown(0.5);
    }
  }
  document.end();
  return result;
}
