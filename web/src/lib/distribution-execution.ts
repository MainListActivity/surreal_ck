import {
  DISTRIBUTION_DISPOSITION_LABELS,
  toCents,
  centsToYuan,
  type ClaimsDistributionResult,
  type DistributionDisposition,
  type DistributionPriorityTier,
} from "@surreal-ck/shared/claims-distribution";
import { claimCsvCell } from "@surreal-ck/shared/claims-portal";
import { StringRecordId, type DateTime, type RecordId } from "surrealdb";
import { listEmployeeClaims, type EmployeeClaim } from "./bankruptcy-case";
import { loadDistributionReconRows } from "./claims-reconcile";
import { listEstateAssets, listEstateExpenses } from "./estate-ledger";
import type { SurrealConn } from "./surreal";
import type { WorkbookCsvFile } from "./workbook-csv-export";

export const PAYOUT_STATUS_LABELS = {
  pending: "待执行",
  paid: "已划付",
  escrowed: "已提存",
  released: "已解除提存",
} as const;

export type PayoutStatus = keyof typeof PAYOUT_STATUS_LABELS;
export type DistributionBatch = { batch_name: string; ruling_id: RecordId; line_count: number };

export type DistributionBatchItem = {
  id: RecordId;
  batch_name: string;
  line_no: number;
  creditor_name: string;
  roster_id?: RecordId;
  identity_hint: string;
  priority_tier: DistributionPriorityTier;
  confirmed_amount: number;
  allocated_amount: number;
  disposition: DistributionDisposition;
  payout_status: PayoutStatus;
  receipt_no?: string;
  escrow_receipt_no?: string;
  updated_at: DateTime;
};

type PayoutAccount = {
  roster_id: RecordId;
  account_name: string;
  bank_name: string;
  account_number: string;
  bank_code?: string;
};

type QueryConn = Pick<SurrealConn, "query">;

export async function loadDistributionSources(conn: QueryConn) {
  const [reconRows, assets, expenses, employees, accounts] = await Promise.all([
    loadDistributionReconRows(conn),
    listEstateAssets(conn),
    listEstateExpenses(conn),
    listEmployeeClaims(conn),
    conn.query<Pick<PayoutAccount, "roster_id">>("SELECT roster_id FROM creditor_payout_account; /* redact */"),
  ]);
  const payoutRosterIds = new Set(accounts.map((account) => String(account.roster_id)));
  return { reconRows, assets, expenses, employees, payoutRosterIds };
}

export function employeeDistributionClaims(
  employees: readonly EmployeeClaim[],
  rosterByCode: ReadonlyMap<string, string>,
) {
  return employees.filter((row) => row.publicity_status !== "draft").map((row) => {
    const identityCode = row.identity_code?.trim().toUpperCase() ?? "";
    return {
      creditorName: row.employee_name,
      identityCode,
      rosterId: row.roster_id ? String(row.roster_id) : rosterByCode.get(identityCode),
      claimNature: "劳动债权",
      confirmedAmount: row.total_amount,
      portalStage: row.publicity_status === "objected" ? "objected" as const : null,
    };
  });
}

export function listDistributionBatches(conn: QueryConn): Promise<DistributionBatch[]> {
  return conn.query<DistributionBatch>(`SELECT batch_name, ruling_id, count() AS line_count FROM distribution_batch_item
    GROUP BY batch_name, ruling_id ORDER BY batch_name; /* redact */`);
}

export function listDistributionBatchItems(conn: QueryConn, batch: string): Promise<DistributionBatchItem[]> {
  return conn.query<DistributionBatchItem>(`SELECT * FROM distribution_batch_item
    WHERE batch_name = $batch ORDER BY line_no; /* redact */`, { batch });
}

export async function saveDistributionBatch(conn: QueryConn, name: string, rulingId: string, result: ClaimsDistributionResult) {
  const batchName = name.trim();
  if (!batchName || batchName.length > 160) throw new Error("请填写 1 至 160 字的批次名称");
  if (!rulingId.startsWith("court_ruling:")) throw new Error("请选择认可本分配方案的法院裁定");
  if (!result.rows.length || result.totals.unmatchedSecuredCollateral > 0) {
    throw new Error("请核对分配明细及未匹配担保物后再登记批次");
  }

  const rows = result.rows.map((row, index) => ({
    batch_name: batchName,
    ruling_id: new StringRecordId(rulingId),
    line_no: index + 1,
    creditor_name: row.creditor_name,
    roster_id: row.roster_id ? new StringRecordId(row.roster_id) : undefined,
    submission_ids: row.submission_ids.map((id) => new StringRecordId(id)),
    identity_hint: row.identity_hint,
    priority_tier: row.priority_tier,
    confirmed_amount: row.confirmed_amount,
    allocated_amount: row.allocated_amount,
    disposition: row.disposition,
  }));
  // 一条 INSERT 原子登记整批，名称和裁定的唯一索引防止重复生成。
  const saved = await conn.query("INSERT INTO distribution_batch_item $rows RETURN id; /* redact */", { rows });
  if (saved.length !== rows.length) throw new Error("批次登记失败，请确认管理员权限");
  return batchName;
}

export function nextPayoutStatus(row: DistributionBatchItem): Exclude<PayoutStatus, "pending"> | undefined {
  if (row.allocated_amount <= 0) return;
  if (row.payout_status === "escrowed") return "released";
  if (row.payout_status !== "pending") return;
  if (row.disposition === "payable") return "paid";
  if (row.disposition !== "subordinated_zero") return "escrowed";
}

export async function saveDistributionReceipt(conn: QueryConn, row: DistributionBatchItem, receipt: string): Promise<void> {
  const status = nextPayoutStatus(row);
  const receiptNo = receipt.trim();
  if (!status || !receiptNo || receiptNo.length > 256) throw new Error("请核对执行状态及 1 至 256 字的回单编号");
  const data = {
    payout_status: status,
    receipt_no: receiptNo,
    ...(status === "escrowed" && { escrow_receipt_no: receiptNo }),
  };
  const updated = await conn.query(
    "UPDATE $id MERGE $data WHERE updated_at = $updated RETURN id; /* redact */",
    { id: row.id, data, updated: row.updated_at },
  );
  if (updated.length !== 1) throw new Error("执行记录已更新或无法登记回单，请刷新后重试");
}

function csv(rows: readonly (readonly unknown[])[]): string {
  return "\uFEFF" + rows.map((row) => row.map(claimCsvCell).join(",")).join("\r\n") + "\r\n";
}

export async function buildBankPayoutCsv(conn: QueryConn, batch: string): Promise<WorkbookCsvFile> {
  const rows = await conn.query<DistributionBatchItem & { disputed: boolean }>(`
    SELECT *, array::any(submission_ids ?? [], |$id| $id.portal_stage INSIDE ['objected', 'litigation_pending']) AS disputed
    FROM distribution_batch_item WHERE batch_name = $batch AND disposition = 'payable'
      AND payout_status = 'pending' AND allocated_amount > 0 ORDER BY line_no; /* redact */`, { batch });
  if (!rows.length) throw new Error("该批次没有待划付金额");
  if (rows.some((row) => row.disputed)) throw new Error("批次含新增未决争议，请核对裁定与分配方案后导出");
  const accounts = await conn.query<PayoutAccount>(`
    SELECT roster_id, account_name, bank_name, account_number, bank_code FROM creditor_payout_account
    WHERE roster_id INSIDE $ids; /* redact */`,
  { ids: [...new Set(rows.map((row) => String(row.roster_id)))].map((id) => new StringRecordId(id)) });
  const byRoster = new Map(accounts.map((account) => [String(account.roster_id), account]));
  const records = rows.map((row) => {
    const account = byRoster.get(String(row.roster_id));
    if (!account) throw new Error("有待划付债权人缺少收款账户，请先核对登记信息");
    return [account.account_name, account.bank_name, account.account_number, account.bank_code, row.allocated_amount.toFixed(2)];
  });
  return { fileName: "网银批量代发清单.csv", content: csv([["收款户名", "开户行", "账号", "联行号", "实发金额"], ...records]) };
}

export function buildEscrowRegisterCsv(rows: readonly DistributionBatchItem[]): WorkbookCsvFile {
  const records = rows.filter((row) => row.allocated_amount > 0 &&
    (row.disposition === "escrow_litigation" || row.disposition === "escrow_unclaimed"));
  return {
    fileName: "法定提存专户备查清单.csv",
    content: csv([
      ["批次名称", "行号", "债权人名称", "身份尾号", "清偿顺位", "确认金额", "提存金额", "处置方式", "执行状态", "提存回单编号", "最新回单编号", "更新时间"],
      ...records.map((row) => [
        row.batch_name, row.line_no, row.creditor_name, row.identity_hint, row.priority_tier,
        row.confirmed_amount.toFixed(2), row.allocated_amount.toFixed(2),
        DISTRIBUTION_DISPOSITION_LABELS[row.disposition], PAYOUT_STATUS_LABELS[row.payout_status],
        row.escrow_receipt_no, row.receipt_no, row.updated_at.toISOString(),
      ]),
    ]),
  };
}

export function distributionAmountFor(
  rows: readonly Pick<DistributionBatchItem, "disposition" | "allocated_amount">[],
  ...dispositions: DistributionDisposition[]
): number {
  return centsToYuan(rows.reduce((total, row) =>
    dispositions.includes(row.disposition) ? total + toCents(row.allocated_amount) : total, 0));
}
