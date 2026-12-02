import {
  BANKRUPTCY_DEADLINE_STATUS_LABELS, bankruptcyCalendarDate, evaluateBankruptcyDeadlines, loadBankruptcyDeadlineFacts,
} from "@surreal-ck/shared/bankruptcy-deadlines";
import { DISTRIBUTION_DISPOSITION_LABELS } from "@surreal-ck/shared/claims-distribution";
import {
  CLAIM_OBJECTION_STATUS_LABELS, CLAIM_PROGRESS_LABELS, EMPLOYEE_CLAIM_PUBLICITY_LABELS, OPEN_CLAIM_OBJECTION_STATUSES, publicClaimStage,
  type ClaimObjectionKind, type ClaimObjectionStatus, type ClaimProgressStage,
} from "@surreal-ck/shared/claims-portal";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";
import type { DateTime } from "surrealdb";
import { CASE_PROCEDURE_LABELS, COURT_RULING_LABELS, listCourtRulings, loadBankruptcyCase, type EmployeeClaim } from "./bankruptcy-case";
import { PAYOUT_STATUS_LABELS, type DistributionBatchItem } from "./distribution-execution";
import { downloadFile } from "./download-file";
import { ESTATE_ASSET_CATEGORIES, ESTATE_ASSET_STATUSES, ESTATE_EXPENSE_KINDS, listEstateAssets, listEstateExpenses } from "./estate-ledger";
import {
  effectiveReorgMilestoneStatus, loadReorgExecution, REORG_INVESTOR_ROLES, REORG_INVESTOR_STATUSES,
  REORG_MILESTONE_STATUSES, summarizeReorgExecution,
} from "./reorg-execution";
import type { SurrealConn } from "./surreal";

type DossierEmployee = Pick<EmployeeClaim, "employee_name" | "wage_amount" | "compensation_amount" | "total_amount" | "publicity_status">;
type DossierDistribution = Pick<DistributionBatchItem,
  "batch_name" | "line_no" | "parent_batch_name" | "creditor_name" | "identity_hint" | "priority_tier" | "confirmed_amount"
  | "allocated_amount" | "disposition" | "is_disputed_reserve" | "payout_status" | "receipt_no" | "escrow_receipt_no" | "judgment_note" | "updated_at">
  & { ruling_number?: string };
type DossierObjection = {
  kind: ClaimObjectionKind; status: ClaimObjectionStatus; requested_amount?: number; lawsuit_case_no?: string; replied_at?: DateTime;
};
type DossierMeeting = {
  title: string; status: "open" | "closed"; scheduled_at: DateTime; ended_at?: DateTime; archived_at?: DateTime;
  archived_count: number; has_attendance_sheet: boolean; has_vote_sheet: boolean;
};
type DossierNote = { title: string; started_at: DateTime; summary?: string };

// 导出只读取所需业务列。自由文本可能被粘贴进身份证、统一社会信用代码或账户号码，渲染时统一脱敏。
type Cell = string | number | { amount: number } | undefined | null;

function dossierCell(value: Cell): string {
  if (value === undefined || value === null || value === "") return "—";
  if (typeof value === "number") return String(value);
  if (typeof value === "object") return currency(value.amount);
  const mask = (text: string) => `〔尾号 ${text.replace(/[^a-z0-9]/giu, "").slice(-4)}〕`;
  return value.normalize("NFKC")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, "")
    .replace(/((?:身份证(?:号|号码)?|证件号(?:码)?|护照(?:号|号码)?|银行账号|银行卡号|收款账号|账号|帐户号码)\s*[:：]?\s*)([a-z0-9][a-z0-9()-]{4,})/giu,
      (_, label: string, id: string) => label + mask(id))
    .replace(/(?<![a-z0-9])[a-z]\d{6}\([\da-z]\)/giu, mask)
    .replace(/(?<![a-z0-9])[a-z]{1,2}\d{6,10}(?![a-z0-9])/giu, mask)
    .replace(/(?<![a-z0-9])[0-9a-hj-np-rtuwxy]{18}(?![a-z0-9])/giu, (id) => /\d/u.test(id) ? mask(id) : id)
    .replace(/(?<!\d)(?:\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?(?!\d)|\d(?:[ \t-]?\d){7,}[xX]?(?!\d))/gu,
      (text) => /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/u.test(text) ? text : mask(text))
    .replace(/[\r\n\t\u2028\u2029]+/gu, " ")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\|`*_[\]]/gu, "\\$&");
}

function table(headers: readonly string[], rows: readonly (readonly Cell[])[]): string[] {
  if (!rows.length) return ["暂无记录。", ""];
  const line = (cells: readonly Cell[]) => `| ${cells.map(dossierCell).join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line), ""];
}

const currency = (value?: number) => value === undefined ? "待登记" : `¥${value.toFixed(2)}`;
const money = (value?: number) => value === undefined ? "—" : { amount: value };
const timestamp = (value?: DateTime) => formatBeijingTime(value?.toISOString());

export async function buildCaseDossier(conn: Pick<SurrealConn, "query">, referenceDate = new Date()) {
  const [
    caseRecord, facts, rulings, employees, claims, objections, meetings, notes, reorg, assets, expenses, distributions,
  ] = await Promise.all([
    loadBankruptcyCase(conn),
    loadBankruptcyDeadlineFacts(conn),
    listCourtRulings(conn),
    conn.query<DossierEmployee>(`SELECT employee_name, wage_amount, compensation_amount, total_amount, publicity_status
      FROM employee_claim WHERE publicity_status != 'draft' ORDER BY employee_name, id; /* redact */`),
    conn.query<{ portal_stage?: ClaimProgressStage; status: string; total: number }>(`SELECT portal_stage, status, count() AS total
      FROM claim_submission WHERE status != 'draft' GROUP BY portal_stage, status; /* redact */`),
    conn.query<DossierObjection>(`SELECT kind, status, requested_amount, lawsuit_case_no, replied_at
      FROM claim_objection ORDER BY created_at, id; /* redact */`),
    conn.query<DossierMeeting>(`SELECT title, scheduled_at, ended_at, archived_at, status,
      array::len(roster_snapshot ?? []) AS archived_count, attendance_sheet != NONE AS has_attendance_sheet,
      vote_sheet != NONE AS has_vote_sheet FROM roster_meeting ORDER BY scheduled_at, id; /* redact */`),
    conn.query<DossierNote>(`SELECT title, started_at, minutes.summary AS summary
      FROM meeting_note WHERE kind = 'roster' AND minutes_status = 'ready' ORDER BY started_at, id; /* redact */`),
    loadReorgExecution(conn),
    listEstateAssets(conn),
    listEstateExpenses(conn),
    conn.query<DossierDistribution>(`SELECT batch_name, line_no, parent_batch_name, ruling_id.ruling_number AS ruling_number,
      creditor_name, identity_hint, priority_tier,
      confirmed_amount, allocated_amount, disposition, is_disputed_reserve, payout_status, receipt_no, escrow_receipt_no,
      judgment_note, updated_at FROM distribution_batch_item ORDER BY batch_name, line_no; /* redact */`),
  ]);
  if (!caseRecord) throw new Error("请先建立案件主档");
  const day = bankruptcyCalendarDate(referenceDate);
  if (!day) throw new Error("请核对归档日期");
  const deadlines = facts ? evaluateBankruptcyDeadlines({ ...facts, referenceDate: day }) : [];
  const reorgTotals = summarizeReorgExecution(reorg.investors, reorg.milestones, day);
  const claimsByStage = new Map<string, number>();
  for (const row of claims) {
    const stage = publicClaimStage(row.portal_stage, row.status);
    const label = stage ? CLAIM_PROGRESS_LABELS[stage] : "待审查";
    claimsByStage.set(label, (claimsByStage.get(label) ?? 0) + row.total);
  }
  const openObjections = objections.filter((row) => OPEN_CLAIM_OBJECTION_STATUSES.some((status) => row.status === status));
  const lawsuits = objections.filter((row) => row.lawsuit_case_no);
  const closedLawsuits = lawsuits.filter((row) => !openObjections.includes(row));
  const lines = [
    "# 破产程序全案工作报告及电子卷宗归档目录", "",
    `归档日期（北京时间） ${day}`, "",
    "## 一、案件主档", "",
    ...table(["事项", "登记内容"], [
      ["案件名称", caseRecord.case_name], ["法院案号", caseRecord.case_number], ["受理法院", caseRecord.court_name],
      ["债务人", caseRecord.debtor_name], ["管理人", caseRecord.administrator_name],
      ["当前程序", CASE_PROCEDURE_LABELS[caseRecord.procedure_type]], ["裁定受理日", caseRecord.acceptance_date],
      ["宣告破产日", caseRecord.bankruptcy_declared_at], ["终结裁定日期", bankruptcyCalendarDate(facts?.closureDate)],
      ["法院核定管理人报酬", money(caseRecord.court_approved_remuneration)],
    ]),
    "### 程序转换", "",
    ...table(["日期", "原程序", "现程序", "裁定文号"], (caseRecord.procedure_conversions ?? []).map((row) =>
      [row.converted_at, CASE_PROCEDURE_LABELS[row.from], CASE_PROCEDURE_LABELS[row.to], row.ruling_number])),
    "## 二、法定时限状态", "",
    ...table(["条文", "事项", "期限", "状态", "计算依据"], deadlines.map((row) =>
      [row.article, row.label, row.dueDate, BANKRUPTCY_DEADLINE_STATUS_LABELS[row.status], row.basis])),
    "## 三、法院裁定目录", "",
    ...table(["日期", "类型", "文号", "摘要"], rulings.map((row) =>
      [row.ruled_at, COURT_RULING_LABELS[row.ruling_type], row.ruling_number, row.summary])),
    "## 四、职工债权公示清单", "",
    ...table(["职工", "工资", "补偿", "合计", "公示状态"], employees.map((row) =>
      [row.employee_name, money(row.wage_amount), money(row.compensation_amount), money(row.total_amount), EMPLOYEE_CLAIM_PUBLICITY_LABELS[row.publicity_status]])),
    "## 五、债权审查、异议与诉讼结案汇总", "",
    ...table(["审查阶段", "申报笔数"], [...claimsByStage]),
    `异议共 ${objections.length} 笔，其中未结 ${openObjections.length} 笔。已登记案号的诉讼 ${lawsuits.length} 笔，结案 ${closedLawsuits.length} 笔。`, "",
    ...table(["异议类别", "处理状态", "争议金额", "诉讼案号", "处理时间"], objections.map((row) =>
      [row.kind === "self" ? "本人异议" : "交叉异议", CLAIM_OBJECTION_STATUS_LABELS[row.status],
        money(row.requested_amount), row.lawsuit_case_no, timestamp(row.replied_at)])),
    "## 六、历次债权人会议归档", "",
    ...table(["会议名称", "计划召开", "结束", "归档", "归档名册人数", "出席表", "表决表"], meetings.map((row) =>
      [row.title, timestamp(row.scheduled_at), row.ended_at ? timestamp(row.ended_at) : row.status === "closed" ? "已关闭" : "未结束",
        row.archived_at ? timestamp(row.archived_at) : "待归档", row.archived_count, row.has_attendance_sheet ? "已登记" : "—",
        row.has_vote_sheet ? "已登记" : "—"])),
    "### 会议纪要摘要", "",
    ...table(["会议名称", "开始时间", "摘要"], notes.map((row) => [row.title, timestamp(row.started_at), row.summary])),
    "## 七、重整投资与计划执行监督", "",
    `计划实际清偿 ${currency(reorgTotals.repayment.actual)} / ${currency(reorgTotals.repayment.planned)}，总体履约进度 ${reorgTotals.repayment.pct?.toFixed(2) ?? "—"}${reorgTotals.repayment.pct === null ? "" : "%"}。`, "",
    ...table(["投资人", "类型", "承诺金额", "保证金", "已到位投资款", "状态"], reorg.investors.map((row) =>
      [row.investor_name, REORG_INVESTOR_ROLES[row.investor_role], money(row.committed_amount), money(row.deposit_amount),
        money(row.paid_amount), REORG_INVESTOR_STATUSES[row.status]])),
    ...table(["分期", "组别", "到期日", "计划清偿", "实际清偿", "状态", "监督备注"], reorg.milestones.map((row) =>
      [row.installment_title, row.target_group, row.due_date, money(row.planned_amount), money(row.actual_paid_amount),
        REORG_MILESTONE_STATUSES[effectiveReorgMilestoneStatus(row, day)], row.supervision_note])),
    ...table(["监督期报告摘要"], [[reorg.report?.reorg_supervision_report]]),
    "## 八、财产及费用台账", "",
    ...table(["财产", "类别", "状态", "评估价值", "变现净额", "备注"], assets.map((row) =>
      [row.asset_name, ESTATE_ASSET_CATEGORIES[row.category], ESTATE_ASSET_STATUSES[row.status], money(row.appraisal_value),
        money(row.realized_net_value), row.note])),
    ...table(["费用", "类型", "金额", "状态", "备注"], expenses.map((row) =>
      [row.title, ESTATE_EXPENSE_KINDS[row.kind], money(row.amount), row.paid ? "已支付" : "未支付", row.note])),
    "## 九、历次分配与银行、提存回单清单", "",
    ...table(["批次", "行号", "认可裁定", "冲回来源批次", "债权人", "身份尾号", "清偿顺位", "计入金额", "分配额", "处置方式", "执行状态", "提存回单", "划付或冲回回单", "处置依据", "更新时间"],
      distributions.map((row) => [
        row.batch_name, row.line_no, row.ruling_number, row.parent_batch_name, row.creditor_name, row.identity_hint, row.priority_tier,
        money(row.confirmed_amount), money(row.allocated_amount),
        row.is_disputed_reserve ? "第119条争议差额预留提存" : DISTRIBUTION_DISPOSITION_LABELS[row.disposition],
        PAYOUT_STATUS_LABELS[row.payout_status], row.escrow_receipt_no, row.receipt_no, row.judgment_note, timestamp(row.updated_at),
      ])),
  ];
  return { fileName: "破产程序全案工作报告及电子卷宗归档目录.md", content: lines.join("\n") };
}

export function downloadCaseDossier(file: Awaited<ReturnType<typeof buildCaseDossier>>) {
  downloadFile(new Blob([file.content], { type: "text/markdown;charset=utf-8" }), file.fileName);
}
