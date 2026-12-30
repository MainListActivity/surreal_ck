import { fileURLToPath } from "node:url";
import { documentTime } from "@surreal-ck/shared/date-format";
import PDFDocument from "pdfkit";
import {
  CLAIM_ATTACHMENT_LABELS,
  CLAIM_NATURE_LABELS,
  CLAIM_OBJECTION_STATUS_LABELS,
  CLAIM_PROGRESS_EVENT_LABELS,
  SUPPLEMENT_FEE_STATUS_LABELS,
  claimObjectionReceiptNo,
  claimReceiptNo,
  formatClaimPortalTime,
  formatClaimPrioritySummary,
  type ClaimItem,
  type ClaimPortalSubmission,
} from "@surreal-ck/shared/claims-portal";
import type { ClaimsPortalService } from "./service";

type PortalRecord = Pick<Awaited<ReturnType<ClaimsPortalService["getSubmission"]>>,
  "attachments" | "supplements" | "progress" | "decisions" | "objections" | "transfers">;

const fontPath = fileURLToPath(new URL(
  "../fonts/NotoSansHans-Regular.otf",
  import.meta.resolve("@embedpdf/fonts-sc"),
));

function value(input: number | string | null): string {
  return typeof input === "number" ? input.toFixed(2) : input || "—";
}

function legacyTime(input: string | null): string {
  return input ? `${formatClaimPortalTime(input)} (UTC+8)` : "—";
}

const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 12 });

function renderClaimItems(document: PDFKit.PDFDocument, submission: ClaimPortalSubmission): void {
  const items: (Omit<ClaimItem, "nature"> & { nature: ClaimItem["nature"] | null })[] = submission.claimItems?.length ? submission.claimItems : [{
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
    const priority = formatClaimPrioritySummary(item);
    // 表格中的长文本转到表后，交由 PDFKit 正文自动分页。
    const titleFits = document.heightOfString(title, { width: widths[0] - 12 }) <= 100;
    const priorityFits = document.heightOfString(priority, { width: widths[5] - 12 }) <= 100;
    if (!titleFits) details.push(`${label}名称：${title}`);
    if (!priorityFits) details.push(`${label}担保/优先权主张：${priority}`);
    if (item.note) details.push(`${label}备注：${item.note}`);
    const interest = [
      item.interest_start && `起息日 ${item.interest_start}`,
      item.interest_end && `止息日（不含）${item.interest_end}`,
      item.annual_rate != null && `年利率 ${percent.format(item.annual_rate)}`,
    ].filter(Boolean).join(" · ");
    if (interest) details.push(`${label}计息：${interest}`);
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

export function renderClaimRecordPdf(record: PortalRecord, submission: ClaimPortalSubmission, workspaceName: string, zone?: string): Promise<Buffer> {
  const time = zone ? documentTime(zone) : legacyTime;
  const title = "债权申报回执与往来记录";
  const document = new PDFDocument({ size: "A4", margin: 44, info: { Title: title } });
  const result = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.once("end", () => resolve(Buffer.concat(chunks)));
    document.once("error", reject);
  });
  document.font(fontPath).fontSize(18).text(title).moveDown().fontSize(11);
  const reference = `申报编号：${claimReceiptNo(submission.id) ?? "—"}`;
  const referenceX = document.x;
  const availableWidth = document.page.width - document.page.margins.right - referenceX;
  const referenceFontSize = Math.min(11, 11 * availableWidth / document.widthOfString(reference));
  document.fontSize(referenceFontSize).text(reference, { lineBreak: false });
  // 单行文本只移动横向光标，下一项从原左边距另起一行。
  document.x = referenceX;
  document.fontSize(11).moveDown();
  document.text(`工作区/案件名称：${workspaceName}`);
  document.text(`识别码：${value(submission.identityCode)}`);
  if (submission.paper) {
    document.text(`管理人代录 · 收到日期：${submission.paper.received}（${submission.paper.zone}）${submission.paper.review ? " · 需复核" : ""}`);
  }
  document.text(`首次提交时间：${time(submission.submittedAt)}`);
  document.text(`最近更新时间：${time(submission.updatedAt)}`);
  document.text(`申报本金：${value(submission.principal)}　固定利息：${value(submission.fixedInterest)}　违约金/费用：${value(submission.penalty)}`);
  if (submission.isLateSupplement) {
    document.text(`逾期补充申报（第 56 条） · 审查费状态：${SUPPLEMENT_FEE_STATUS_LABELS[submission.supplementFeeStatus ?? "unpaid"]}`);
    if (submission.supplementFeeNote) document.text(submission.supplementFeeNote);
  }
  if (submission.interestStart || submission.interestEnd) {
    document.text(`计息区间：${value(submission.interestStart?.slice(0, 10) ?? null)} 至 ${value(submission.interestEnd?.slice(0, 10) ?? null)}`);
  }
  if (submission.statement) document.text(`申报说明：${submission.statement}`);
  renderClaimItems(document, submission);

  if (record.transfers.length) {
    document.moveDown().fontSize(14).text("债权转让溯源记录").fontSize(11);
    for (const transfer of record.transfers) {
      document.text(`受让自 ${transfer.originalCreditorName} · 受让人 ${transfer.transfereeName}`);
      document.text(`通知日期 ${transfer.noticeDate} · 转让金额 ${value(transfer.transferAmount)} 元`);
      if (transfer.note) document.text(`备注：${transfer.note}`);
      document.moveDown(0.5);
    }
  }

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
  // 门户按创建时间和记录 ID 倒序读取，留存记录沿用补正往来的正序。
  const objections = record.objections.filter((objection) => objection.submittedByMe).reverse();
  if (objections.length) {
    document.moveDown().fontSize(14).text("异议与管理人复核").fontSize(11);
    for (const objection of objections) {
      const receipt = objection.receiptNo ?? claimObjectionReceiptNo(objection.id);
      document.text(`${receipt} · 本人提出 · ${CLAIM_OBJECTION_STATUS_LABELS[objection.status]}`);
      document.text(`关联申报 ${claimReceiptNo(objection.targetSubmissionId, objection.targetSubmissionId !== submission.id)} · ${time(objection.createdAt)}`);
      if (objection.requestedAmount !== null) document.text(`争议请求金额：${value(objection.requestedAmount)} 元`);
      if (objection.grounds) document.text(`异议书面理由：${objection.grounds}`);
      if (objection.lawsuitCaseNo) document.text(`关联诉讼案号：${objection.lawsuitCaseNo}`);
      if (objection.managerReply) document.text(`管理人回复：${objection.managerReply}`);
      if (objection.repliedAt) document.text(`复核时间：${time(objection.repliedAt)}`);
      document.moveDown(0.5);
    }
  }
  document.end();
  return result;
}
