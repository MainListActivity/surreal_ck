import { CaseExecutionError } from "./case-execution-error";
import {
  DISTRIBUTION_DISPOSITION_LABELS,
  calculateSupplementalDistribution,
  toCents,
  centsToYuan,
  type ClaimsDistributionResult,
  type DistributionDisposition,
  type DistributionPriorityTier,
  type DistributionRow,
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
  forfeited: "已冲回追加池",
} as const;

export type PayoutStatus = keyof typeof PAYOUT_STATUS_LABELS;
export type DistributionBatch = { batch_name: string; ruling_id: RecordId; line_count: number };

export type DistributionBatchItem = {
  id: RecordId;
  batch_name: string;
  ruling_id: RecordId;
  line_no: number;
  creditor_name: string;
  roster_id?: RecordId;
  submission_ids?: RecordId[];
  parent_batch_name?: string;
  original_item_id?: RecordId;
  is_disputed_reserve?: boolean;
  identity_hint: string;
  priority_tier: DistributionPriorityTier;
  confirmed_amount: number;
  allocated_amount: number;
  disposition: DistributionDisposition;
  payout_status: PayoutStatus;
  receipt_no?: string;
  escrow_receipt_no?: string;
  judgment_note?: string;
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
  if (!rulingId.startsWith("court_ruling:")) throw new CaseExecutionError("chooseRuling");
  if (!result.rows.length || result.totals.unmatchedSecuredCollateral > 0) {
    throw new CaseExecutionError("checkDistribution");
  }

  return await insertDistributionBatch(conn, name, new StringRecordId(rulingId), result.rows);
}

async function insertDistributionBatch(
  conn: QueryConn,
  name: string,
  rulingId: RecordId | StringRecordId,
  items: readonly (DistributionRow & { originalItemId?: string })[],
  parentBatchName?: string,
) {
  const batchName = name.trim();
  if (!batchName || batchName.length > 160) throw new CaseExecutionError("invalidBatchName");
  const rows = items.map((row, index) => ({
    batch_name: batchName,
    ruling_id: rulingId,
    line_no: index + 1,
    creditor_name: row.creditor_name,
    roster_id: row.roster_id ? new StringRecordId(row.roster_id) : undefined,
    submission_ids: row.submission_ids.map((id) => new StringRecordId(id)),
    identity_hint: row.identity_hint,
    priority_tier: row.priority_tier,
    confirmed_amount: row.confirmed_amount,
    allocated_amount: row.allocated_amount,
    disposition: row.disposition,
    is_disputed_reserve: row.is_disputed_reserve,
    parent_batch_name: parentBatchName,
    original_item_id: row.originalItemId ? new StringRecordId(row.originalItemId) : undefined,
  }));
  // 一条 INSERT 原子登记整批，批次名称及行号的唯一索引阻止重复登记。
  const saved = await conn.query("INSERT INTO distribution_batch_item $rows RETURN id; /* redact */", { rows });
  if (saved.length !== rows.length) throw new CaseExecutionError("batchPermission");
  return batchName;
}

export type ReceiptStatus = Exclude<PayoutStatus, "pending">;

export function nextPayoutStatus(row: DistributionBatchItem): "paid" | "escrowed" | undefined {
  if (row.allocated_amount <= 0) return;
  if (row.payout_status !== "pending") return;
  if (row.disposition === "payable") return "paid";
  if (row.disposition !== "subordinated_zero") return "escrowed";
}

export async function saveDistributionReceipt(
  conn: QueryConn,
  row: DistributionBatchItem,
  receipt: string,
  status: ReceiptStatus | undefined = nextPayoutStatus(row),
  judgmentNote?: string,
): Promise<void> {
  const resolvesEscrow = status === "released" || status === "forfeited";
  const receiptNo = receipt.trim();
  const validStatus = resolvesEscrow ? row.payout_status === "escrowed" && row.allocated_amount > 0
    : status !== undefined && status === nextPayoutStatus(row);
  if (!validStatus || !receiptNo || receiptNo.length > 256) throw new CaseExecutionError("invalidReceipt");
  const note = judgmentNote?.trim();
  if (resolvesEscrow && (!note || note.length > 2000)) throw new CaseExecutionError("invalidReleaseBasis");
  const data = {
    payout_status: status,
    receipt_no: receiptNo,
    ...(status === "escrowed" && { escrow_receipt_no: receiptNo }),
    ...(resolvesEscrow && { judgment_note: note }),
  };
  const updated = await conn.query(
    "UPDATE $id MERGE $data WHERE updated_at = $updated RETURN id; /* redact */",
    { id: row.id, data, updated: row.updated_at },
  );
  if (updated.length !== 1) throw new CaseExecutionError("receiptChanged");
}

export async function loadSupplementalDistribution(conn: QueryConn, batch: string) {
  const entries = await conn.query<DistributionBatchItem & { root_batch_name?: string }>(`
    SELECT *, original_item_id.batch_name AS root_batch_name FROM distribution_batch_item
    WHERE batch_name = $batch OR parent_batch_name = $batch ORDER BY batch_name, line_no; /* redact */`, { batch });
  const sources = entries.filter((row) => row.batch_name === batch && row.payout_status === "forfeited");
  const first = sources[0];
  if (!first) return null;
  const poolAmount = centsToYuan(sources.reduce((total, row) => total + toCents(row.allocated_amount), 0)
    - entries.filter((row) => row.parent_batch_name === batch).reduce((total, row) => total + toCents(row.allocated_amount), 0));
  if (poolAmount <= 0) return null;

  const originals = await conn.query<DistributionBatchItem & { disputed: boolean; can_pay: boolean }>(`
    SELECT *, (array::any(submission_ids ?? [], |$id| $id.portal_stage INSIDE ['objected', 'litigation_pending'])
      OR roster_id.employee_claim_id.publicity_status = 'objected') AS disputed,
      (SELECT VALUE id FROM ONLY creditor_payout_account WHERE roster_id = $parent.roster_id LIMIT 1) != NONE AS can_pay
    FROM distribution_batch_item WHERE batch_name = $root ORDER BY line_no; /* redact */`, { root: first.root_batch_name ?? batch });
  const prior = await conn.query<Pick<DistributionBatchItem, "original_item_id" | "allocated_amount" | "payout_status">>(`
    SELECT original_item_id, allocated_amount, payout_status FROM distribution_batch_item
    WHERE original_item_id INSIDE $ids; /* redact */`, { ids: originals.map((row) => row.id) });
  const committed = new Map<string, number>();
  const forfeited = new Set<string>();
  for (const row of prior) {
    const key = String(row.original_item_id);
    committed.set(key, (committed.get(key) ?? 0) + toCents(row.allocated_amount));
    if (row.payout_status === "forfeited") forfeited.add(key);
  }
  const calculated = calculateSupplementalDistribution(poolAmount, originals.map((row) => ({
    originalItemId: String(row.id),
    creditorName: row.creditor_name,
    identityHint: row.identity_hint,
    rosterId: row.roster_id ? String(row.roster_id) : undefined,
    submissionIds: (row.submission_ids ?? []).map(String),
    priorityTier: row.priority_tier,
    unpaidAmount: centsToYuan(Math.max(0, toCents(row.confirmed_amount) - toCents(row.allocated_amount)
      - (committed.get(String(row.id)) ?? 0))),
    canPay: row.can_pay,
    litigationPending: row.disputed || Boolean(row.is_disputed_reserve && row.payout_status !== "released"),
    isDisputedReserve: row.is_disputed_reserve,
    forfeited: row.payout_status === "forfeited" || forfeited.has(String(row.id)),
  })));
  return { ...calculated, poolAmount, sources, parentBatchName: batch, rulingId: first.ruling_id };
}

export type SupplementalDistributionPreview = NonNullable<Awaited<ReturnType<typeof loadSupplementalDistribution>>>;

export async function saveSupplementalDistribution(
  conn: Pick<SurrealConn, "transaction">,
  name: string,
  preview: SupplementalDistributionPreview,
): Promise<string> {
  return await conn.transaction(async (tx) => {
    const current = await loadSupplementalDistribution(tx, preview.parentBatchName);
    if (!current?.rows.length || current.poolAmount !== preview.poolAmount
      || JSON.stringify(current.rows) !== JSON.stringify(preview.rows)) {
      throw new CaseExecutionError("supplementalChanged");
    }
    return await insertDistributionBatch(tx, name, current.rulingId, current.rows, current.parentBatchName);
  }, { retryConflicts: true });
}

function csv(rows: readonly (readonly unknown[])[]): string {
  return "\uFEFF" + rows.map((row) => row.map(claimCsvCell).join(",")).join("\r\n") + "\r\n";
}

export async function buildBankPayoutCsv(conn: QueryConn, batch: string): Promise<WorkbookCsvFile> {
  const rows = await conn.query<DistributionBatchItem & { disputed: boolean }>(`
    SELECT *, (array::any(submission_ids ?? [], |$id| $id.portal_stage INSIDE ['objected', 'litigation_pending'])
      OR roster_id.employee_claim_id.publicity_status = 'objected') AS disputed
    FROM distribution_batch_item WHERE batch_name = $batch AND disposition = 'payable'
      AND payout_status = 'pending' AND allocated_amount > 0 ORDER BY line_no; /* redact */`, { batch });
  if (!rows.length) throw new CaseExecutionError("noPendingPayout");
  if (rows.some((row) => row.disputed)) throw new CaseExecutionError("newDisputes");
  const accounts = await conn.query<PayoutAccount>(`
    SELECT roster_id, account_name, bank_name, account_number, bank_code FROM creditor_payout_account
    WHERE roster_id INSIDE $ids; /* redact */`,
  { ids: [...new Set(rows.map((row) => String(row.roster_id)))].map((id) => new StringRecordId(id)) });
  const byRoster = new Map(accounts.map((account) => [String(account.roster_id), account]));
  const records = rows.map((row) => {
    const account = byRoster.get(String(row.roster_id));
    if (!account) throw new CaseExecutionError("missingPayoutAccount");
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
      ["批次名称", "行号", "债权人名称", "身份尾号", "清偿顺位", "计入金额", "提存金额", "处置方式", "执行状态", "提存回单编号", "最新回单编号", "处置依据", "更新时间"],
      ...records.map((row) => [
        row.batch_name, row.line_no, row.creditor_name, row.identity_hint, row.priority_tier,
        row.confirmed_amount.toFixed(2), row.allocated_amount.toFixed(2),
        DISTRIBUTION_DISPOSITION_LABELS[row.disposition], PAYOUT_STATUS_LABELS[row.payout_status],
        row.escrow_receipt_no, row.receipt_no, row.judgment_note, row.updated_at.toISOString(),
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
