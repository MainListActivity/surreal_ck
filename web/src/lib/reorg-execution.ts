import { CaseExecutionError } from "./case-execution-error";
import type { CaseExecutionErrorCode } from "./i18n/case-execution-errors.zh";
import { isBankruptcyDate } from "@surreal-ck/shared/bankruptcy-deadlines";
import { centsToYuan, toCents } from "@surreal-ck/shared/claims-distribution";
import { Table, type DateTime, type RecordId } from "surrealdb";
import type { CaseProcedure, CourtRulingType } from "./bankruptcy-case";
import type { SurrealConn } from "./surreal";

export const REORG_INVESTOR_ROLES = { strategic: "战略投资人", financial: "财务投资人", restructuring: "重组投资人" } as const;
export const REORG_INVESTOR_STATUSES = {
  intended: "意向", deposit_paid: "保证金已付", performing: "履约中", completed: "已完成", defaulted: "已违约",
} as const;
export const REORG_DEPOSIT_DISPOSITIONS = {
  held: "暂存待处理",
  applied_to_investment: "抵作重整投资款",
  forfeited_to_estate: "违约罚没归入破产财产",
  refunded: "依法退还",
} as const;
export type ReorgDepositDisposition = keyof typeof REORG_DEPOSIT_DISPOSITIONS;
export const REORG_MILESTONE_GROUPS = ["担保组", "职工组", "税款组", "普通组", "共益与费用", "全部组别"] as const;
export const DEFAULT_REORG_MILESTONE_GROUP = REORG_MILESTONE_GROUPS[5];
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
  deposit_disposition?: ReorgDepositDisposition;
  deposit_disposition_amount?: number;
  deposit_disposition_note?: string;
  linked_estate_asset_id?: RecordId;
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
    conn.query<ReorgInvestor & { deposit_asset_exists: boolean }>(`SELECT *,
      linked_estate_asset_id.id != NONE AS deposit_asset_exists
      FROM reorg_investor ORDER BY investor_name, id; /* redact */`),
    conn.query<ReorgMilestone>("SELECT * FROM reorg_plan_milestone ORDER BY due_date, id; /* redact */"),
    conn.query<{ reorg_supervision_report?: string; updated_at: DateTime }>(
      "SELECT reorg_supervision_report, updated_at FROM bankruptcy_case:current; /* redact */"),
  ]);
  return { investors, milestones, report };
}

function ledgerText(value: string, maximum: number, code: CaseExecutionErrorCode): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maximum) throw new CaseExecutionError(code);
  return trimmed;
}

async function saveLedger(
  conn: QueryConn, table: "reorg_investor" | "reorg_plan_milestone", data: Record<string, unknown>, prior?: LedgerRecord,
) {
  const saved = prior
    ? await conn.query("UPDATE $id MERGE $data WHERE updated_at = $updated RETURN id; /* redact */",
      { id: prior.id, data, updated: prior.updated_at })
    : await conn.query("INSERT INTO $table $data RETURN id; /* redact */", { table: new Table(table), data });
  if (saved.length !== 1) throw new CaseExecutionError("ledgerChanged");
}

export function saveReorgInvestor(conn: QueryConn, input: ReorgInvestorInput, prior?: ReorgInvestor) {
  const disposition = input.deposit_disposition ?? prior?.deposit_disposition ?? "held";
  const deposit = toCents(input.deposit_amount, "保证金");
  const amount = disposition === "held" ? 0 : toCents(input.deposit_disposition_amount ?? prior?.deposit_disposition_amount ?? 0, "保证金处置金额");
  if (amount > deposit) throw new CaseExecutionError("depositExceedsPaid");
  const note = input.deposit_disposition_note?.trim();
  return saveLedger(conn, "reorg_investor", {
    investor_name: ledgerText(input.investor_name, 256, "invalidInvestorName"),
    investor_role: input.investor_role,
    committed_amount: centsToYuan(toCents(input.committed_amount, "承诺金额")),
    deposit_amount: centsToYuan(deposit),
    paid_amount: centsToYuan(toCents(input.paid_amount, "已到位金额")),
    status: input.status,
    contact_note: input.contact_note?.trim() ? ledgerText(input.contact_note, 2000, "invalidContactNote") : undefined,
    deposit_disposition: disposition,
    deposit_disposition_amount: centsToYuan(amount),
    ...("deposit_disposition_note" in input && {
      deposit_disposition_note: note ? ledgerText(note, 1000, "invalidDepositBasis") : undefined,
    }),
    ...(input.linked_estate_asset_id && { linked_estate_asset_id: input.linked_estate_asset_id }),
  }, prior);
}

function forfeitedDepositCents(investor: ReorgInvestorInput): number {
  const cents = toCents(investor.deposit_disposition_amount ?? 0, "保证金处置金额");
  if (investor.deposit_disposition !== "forfeited_to_estate" || cents <= 0 || cents > toCents(investor.deposit_amount)) {
    throw new CaseExecutionError("invalidForfeiture");
  }
  return cents;
}

export async function syncForfeitedDepositToEstateAsset(conn: Pick<SurrealConn, "transaction">, investor: ReorgInvestor): Promise<RecordId> {
  forfeitedDepositCents(investor);
  return conn.transaction(async (tx) => {
    // 事务内重读当前关联。重复点击或提交结果未知时重试，始终沿用已提交的财产记录。
    const [current] = await tx.query<ReorgInvestor>("SELECT * FROM $id; /* redact */", { id: investor.id });
    if (!current) throw new CaseExecutionError("missingInvestor");
    const amount = centsToYuan(forfeitedDepositCents(current));
    const prefix = "重整投资人违约罚没保证金（";
    const name = [...current.investor_name].slice(0, 255 - prefix.length).join("");
    const data = {
      asset_name: `${prefix}${name}）`, category: "cash", status: "realized",
      appraisal_value: amount, realized_net_value: amount,
      note: current.deposit_disposition_note?.trim() || "依重整投资协议及终止重整裁定罚没归入破产财产",
    };
    const [existing] = current.linked_estate_asset_id
      ? await tx.query<RecordId>("UPDATE $id MERGE $data RETURN VALUE id; /* redact */", { id: current.linked_estate_asset_id, data })
      : [];
    const [assetId] = existing ? [existing]
      : await tx.query<RecordId>("INSERT INTO estate_asset $data RETURN VALUE id; /* redact */", { data });
    if (!assetId) throw new CaseExecutionError("assetPermission");
    const [saved] = await tx.query(`UPDATE $id SET linked_estate_asset_id = $asset
      WHERE updated_at = $updated RETURN id; /* redact */`, { id: current.id, asset: assetId, updated: current.updated_at });
    if (!saved) throw new CaseExecutionError("ledgerChanged");
    return assetId;
  }, { retryConflicts: true });
}

export function saveReorgMilestone(conn: QueryConn, input: ReorgMilestoneInput, prior?: ReorgMilestone) {
  if (!isBankruptcyDate(input.due_date)) throw new CaseExecutionError("invalidDueDate");
  return saveLedger(conn, "reorg_plan_milestone", {
    installment_title: ledgerText(input.installment_title, 256, "invalidInstallmentName"),
    target_group: input.target_group,
    due_date: input.due_date,
    planned_amount: centsToYuan(toCents(input.planned_amount, "计划清偿金额")),
    actual_paid_amount: centsToYuan(toCents(input.actual_paid_amount, "实际清偿金额")),
    status: input.status,
    supervision_note: input.supervision_note?.trim() ? ledgerText(input.supervision_note, 2000, "invalidSupervisionNote") : undefined,
  }, prior);
}

export async function saveReorgSupervisionReport(conn: QueryConn, summary: string, expectedUpdatedAt: DateTime) {
  const saved = await conn.query(`UPDATE bankruptcy_case:current SET reorg_supervision_report = $report
    WHERE updated_at = $updated RETURN id; /* redact */`, {
    report: summary.trim() ? ledgerText(summary, 4000, "invalidReport") : undefined,
    updated: expectedUpdatedAt,
  });
  if (saved.length !== 1) throw new CaseExecutionError("ledgerChanged");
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
