import { isBankruptcyDate } from "@surreal-ck/shared/bankruptcy-deadlines";
import { centsToYuan, toCents } from "@surreal-ck/shared/claims-distribution";
import { Table, type DateTime, type RecordId } from "surrealdb";
import type { CaseProcedure, CourtRulingType } from "./bankruptcy-case";
import type { SurrealConn } from "./surreal";

export const REORG_INVESTOR_ROLES = { strategic: "战略投资人", financial: "财务投资人", restructuring: "重组投资人" } as const;
export const REORG_INVESTOR_STATUSES = {
  intended: "意向", deposit_paid: "保证金已付", performing: "履约中", completed: "已完成", defaulted: "已违约",
} as const;
export const REORG_MILESTONE_GROUPS = ["担保组", "职工组", "税款组", "普通组", "共益与费用", "全部组别"] as const;
export const REORG_MILESTONE_STATUSES = {
  pending: "待履行", partial: "部分履行", completed: "已完成", overdue: "已逾期", defaulted: "已违约",
} as const;

export type ReorgInvestorInput = {
  investor_name: string;
  investor_role: keyof typeof REORG_INVESTOR_ROLES;
  committed_amount: number;
  deposit_amount: number;
  paid_amount: number;
  status: keyof typeof REORG_INVESTOR_STATUSES;
  contact_note?: string;
};

export type ReorgMilestoneInput = {
  installment_title: string;
  target_group: (typeof REORG_MILESTONE_GROUPS)[number];
  due_date: string;
  planned_amount: number;
  actual_paid_amount: number;
  status: keyof typeof REORG_MILESTONE_STATUSES;
  supervision_note?: string;
};

type LedgerRecord = { id: RecordId; created_at: DateTime; updated_at: DateTime };
export type ReorgInvestor = ReorgInvestorInput & LedgerRecord;
export type ReorgMilestone = ReorgMilestoneInput & LedgerRecord;
type QueryConn = Pick<SurrealConn, "query">;

export function isReorgProcedure(procedure?: CaseProcedure): boolean {
  return procedure === "reorganization" || procedure === "pre_reorganization";
}

export function isReorgApproval(ruling: CourtRulingType): boolean {
  return ruling === "reorg_approval" || ruling === "reorg_cramdown";
}

export async function loadReorgExecution(conn: QueryConn) {
  const [investors, milestones, [report]] = await Promise.all([
    conn.query<ReorgInvestor>("SELECT * FROM reorg_investor ORDER BY investor_name, id; /* redact */"),
    conn.query<ReorgMilestone>("SELECT * FROM reorg_plan_milestone ORDER BY due_date, id; /* redact */"),
    conn.query<{ reorg_supervision_report?: string; updated_at: DateTime }>(
      "SELECT reorg_supervision_report, updated_at FROM bankruptcy_case:current; /* redact */"),
  ]);
  return { investors, milestones, report };
}

function ledgerText(value: string, maximum: number, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maximum) throw new Error(`请填写 1 至 ${maximum} 字的${label}`);
  return trimmed;
}

async function saveLedger(
  conn: QueryConn, table: "reorg_investor" | "reorg_plan_milestone", data: Record<string, unknown>, prior?: LedgerRecord,
) {
  const saved = prior
    ? await conn.query("UPDATE $id MERGE $data WHERE updated_at = $updated RETURN id; /* redact */",
      { id: prior.id, data, updated: prior.updated_at })
    : await conn.query("INSERT INTO $table $data RETURN id; /* redact */", { table: new Table(table), data });
  if (saved.length !== 1) throw new Error("台账记录已更新或无法保存，请刷新后重试");
}

export function saveReorgInvestor(conn: QueryConn, input: ReorgInvestorInput, prior?: ReorgInvestor) {
  return saveLedger(conn, "reorg_investor", {
    investor_name: ledgerText(input.investor_name, 256, "投资人名称"),
    investor_role: input.investor_role,
    committed_amount: centsToYuan(toCents(input.committed_amount, "承诺金额")),
    deposit_amount: centsToYuan(toCents(input.deposit_amount, "保证金")),
    paid_amount: centsToYuan(toCents(input.paid_amount, "已到位金额")),
    status: input.status,
    contact_note: input.contact_note?.trim() ? ledgerText(input.contact_note, 2000, "联系备注") : undefined,
  }, prior);
}

export function saveReorgMilestone(conn: QueryConn, input: ReorgMilestoneInput, prior?: ReorgMilestone) {
  if (!isBankruptcyDate(input.due_date)) throw new Error("请核对重整分期到期日");
  return saveLedger(conn, "reorg_plan_milestone", {
    installment_title: ledgerText(input.installment_title, 256, "分期名称"),
    target_group: input.target_group,
    due_date: input.due_date,
    planned_amount: centsToYuan(toCents(input.planned_amount, "计划清偿金额")),
    actual_paid_amount: centsToYuan(toCents(input.actual_paid_amount, "实际清偿金额")),
    status: input.status,
    supervision_note: input.supervision_note?.trim() ? ledgerText(input.supervision_note, 2000, "监督备注") : undefined,
  }, prior);
}

export async function saveReorgSupervisionReport(conn: QueryConn, summary: string, expectedUpdatedAt: DateTime) {
  const saved = await conn.query(`UPDATE bankruptcy_case:current SET reorg_supervision_report = $report
    WHERE updated_at = $updated RETURN id; /* redact */`, {
    report: summary.trim() ? ledgerText(summary, 4000, "监督期报告摘要") : undefined,
    updated: expectedUpdatedAt,
  });
  if (saved.length !== 1) throw new Error("台账记录已更新或无法保存，请刷新后重试");
}

export function effectiveReorgMilestoneStatus(row: ReorgMilestoneInput, referenceDate: string): ReorgMilestoneInput["status"] {
  if (row.status !== "defaulted" && row.due_date < referenceDate && row.actual_paid_amount < row.planned_amount) return "overdue";
  return row.status;
}

function progress(amounts: readonly (readonly [planned: number, paid: number])[]) {
  let planned = 0;
  let actual = 0;
  let fulfilled = 0;
  for (const [target, paid] of amounts) {
    const targetCents = toCents(target);
    const paidCents = toCents(paid);
    planned += targetCents;
    actual += paidCents;
    fulfilled += Math.min(targetCents, paidCents);
  }
  return { planned: centsToYuan(planned), actual: centsToYuan(actual), pct: planned > 0 ? 100 * fulfilled / planned : null };
}

export function summarizeReorgExecution(
  investors: readonly ReorgInvestorInput[], milestones: readonly ReorgMilestoneInput[], referenceDate: string,
) {
  return {
    investment: progress(investors.map((row) => [row.committed_amount, row.paid_amount])),
    repayment: progress(milestones.map((row) => [row.planned_amount, row.actual_paid_amount])),
    defaultedInvestors: investors.filter((row) => row.status === "defaulted").length,
    atRiskMilestones: milestones.filter((row) => ["overdue", "defaulted"].includes(effectiveReorgMilestoneStatus(row, referenceDate))).length,
  };
}
