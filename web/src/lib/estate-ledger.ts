import { CaseExecutionError } from "./case-execution-error";
import type { CaseExecutionErrorCode } from "./i18n/case-execution-errors.zh";
import { centsToYuan, toCents, type SecuredCollateralPool } from "@surreal-ck/shared/claims-distribution";
import { StringRecordId, type DateTime, type RecordId } from "surrealdb";
import type { SurrealConn } from "./surreal";

export const ESTATE_ASSET_CATEGORIES = {
  real_estate: "不动产",
  equipment: "设备",
  receivable: "应收款",
  cash: "现金",
  equity: "股权",
  other: "其他",
} as const;

export const ESTATE_ASSET_STATUSES = {
  taken_over: "已接管",
  appraised: "已评估",
  auctioning: "变价中",
  realized: "已变现",
  uncollectible: "无法收回",
} as const;

export const ESTATE_EXPENSE_KINDS = {
  bankruptcy_cost: "破产费用",
  common_interest_debt: "共益债务",
  administrator_fee: "管理人报酬",
} as const;

export type EstateAssetInput = {
  asset_name: string;
  category: keyof typeof ESTATE_ASSET_CATEGORIES;
  appraisal_value: number;
  realized_net_value: number;
  status: keyof typeof ESTATE_ASSET_STATUSES;
  collateral_tag?: string;
  secured_creditor_code?: string;
  note?: string;
};

export type EstateExpenseInput = {
  kind: keyof typeof ESTATE_EXPENSE_KINDS;
  title: string;
  amount: number;
  paid: boolean;
  note?: string;
};

type LedgerEntry = { id: RecordId; updated_at: DateTime };
export type EstateAsset = EstateAssetInput & LedgerEntry;
export type EstateExpense = EstateExpenseInput & LedgerEntry;
export type EstateCreditor = { id: RecordId; name: string };
type QueryConn = Pick<SurrealConn, "query">;

export function listEstateAssets(conn: QueryConn): Promise<EstateAsset[]> {
  return conn.query<EstateAsset>("SELECT * FROM estate_asset ORDER BY created_at, id; /* redact */");
}

export function listEstateExpenses(conn: QueryConn): Promise<EstateExpense[]> {
  return conn.query<EstateExpense>("SELECT * FROM estate_expense ORDER BY created_at, id; /* redact */");
}

export function estateCollateralInputs(assets: readonly EstateAssetInput[]): (SecuredCollateralPool & { status: string })[] {
  return assets.map((asset) => ({
    status: asset.status,
    realizedNetValue: asset.realized_net_value,
    collateralTag: asset.collateral_tag,
    rosterId: asset.secured_creditor_code,
  }));
}

export function estateExpenseTotal(expenses: readonly EstateExpenseInput[]): number {
  return centsToYuan(expenses.reduce((sum, entry) => sum + toCents(entry.amount), 0));
}

export function estateDistributionCosts(expenses: readonly EstateExpenseInput[], courtApproved?: number) {
  const recordedRemuneration = estateExpenseTotal(expenses.filter((entry) => entry.kind === "administrator_fee"));
  const remuneration = courtApproved ?? recordedRemuneration;
  const otherCosts = estateExpenseTotal(expenses.filter((entry) => entry.kind !== "administrator_fee"));
  return { remuneration, recordedRemuneration, total: centsToYuan(toCents(otherCosts) + toCents(remuneration)) };
}

function titleField(value: string, code: CaseExecutionErrorCode): string {
  const title = value.trim();
  if (!title || title.length > 256) throw new CaseExecutionError(code);
  return title;
}

export async function saveEstateAsset(conn: QueryConn, input: EstateAssetInput, prior?: LedgerEntry): Promise<void> {
  const rosterId = input.secured_creditor_code?.trim() || undefined;
  if (rosterId && !rosterId.startsWith("creditor_roster:")) throw new CaseExecutionError("chooseSecuredCreditor");
  const data = {
    ...input,
    asset_name: titleField(input.asset_name, "invalidAssetName"),
    appraisal_value: centsToYuan(toCents(input.appraisal_value, "评估价值")),
    realized_net_value: centsToYuan(toCents(input.realized_net_value, "变现净额")),
    collateral_tag: input.collateral_tag?.trim() || undefined,
    secured_creditor_code: rosterId,
    note: input.note?.trim() || undefined,
  };
  const rows = await conn.query(prior
    ? "UPDATE $id MERGE $data WHERE updated_at = $updated RETURN id; /* redact */"
    : "CREATE estate_asset CONTENT $data RETURN id; /* redact */",
  { data, ...(prior && { id: prior.id, updated: prior.updated_at }) });
  if (rows.length !== 1) throw new CaseExecutionError("ledgerChanged");
}

export async function saveEstateExpense(conn: QueryConn, input: EstateExpenseInput, prior?: LedgerEntry): Promise<void> {
  const data = {
    ...input,
    title: titleField(input.title, "invalidExpenseName"),
    amount: centsToYuan(toCents(input.amount, "费用金额")),
    note: input.note?.trim() || undefined,
  };
  const rows = await conn.query(prior
    ? "UPDATE $id MERGE $data WHERE updated_at = $updated RETURN id; /* redact */"
    : "CREATE estate_expense CONTENT $data RETURN id; /* redact */",
  { data, ...(prior && { id: prior.id, updated: prior.updated_at }) });
  if (rows.length !== 1) throw new CaseExecutionError("expenseChanged");
}

export async function removeEstateEntry(conn: QueryConn, entry: LedgerEntry): Promise<void> {
  const rows = await conn.query("DELETE $id WHERE updated_at = $updated RETURN BEFORE; /* redact */",
    { id: new StringRecordId(String(entry.id)), updated: entry.updated_at });
  if (rows.length !== 1) throw new CaseExecutionError("deleteChanged");
}
