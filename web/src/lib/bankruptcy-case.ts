import { DateTime, StringRecordId } from "surrealdb";
import type { EmployeeClaimPublicityStatus } from "@surreal-ck/shared/claims-portal";
import { roundCents } from "@surreal-ck/shared/claims-interest";
import type { SurrealConn } from "./surreal";

export const CASE_PROCEDURE_LABELS = {
  liquidation: "破产清算",
  reorganization: "重整",
  conciliation: "和解",
  pre_reorganization: "预重整",
} as const;
export type CaseProcedure = keyof typeof CASE_PROCEDURE_LABELS;

export const COURT_RULING_LABELS = {
  acceptance: "受理破产申请",
  claims_confirmation: "确认债权表",
  reorg_approval: "批准重整计划",
  reorg_cramdown: "强制批准重整计划",
  reorg_to_liquidation: "终止重整并宣告破产",
  conciliation_approval: "认可和解协议",
  distribution_approval: "认可分配方案",
  closure: "终结破产程序",
} as const;
export type CourtRulingType = keyof typeof COURT_RULING_LABELS;

export type BankruptcyCaseInput = {
  case_name: string;
  case_number?: string;
  court_name?: string;
  debtor_name?: string;
  administrator_name?: string;
  procedure_type: CaseProcedure;
  acceptance_date?: string;
  filing_deadline?: string;
  reorg_plan_deadline?: string;
  bankruptcy_declared_at?: string;
};

export type ProcedureConversion = {
  from: CaseProcedure;
  to: CaseProcedure;
  converted_at: string;
  ruling_number?: string;
};

export type BankruptcyCase = BankruptcyCaseInput & {
  updated_at: DateTime;
  procedure_conversions?: ProcedureConversion[];
};

export type EmployeeClaimInput = {
  employee_name: string;
  identity_code?: string;
  wage_amount: number;
  compensation_amount: number;
  publicity_status: EmployeeClaimPublicityStatus;
  note?: string;
};

export type EmployeeClaim = EmployeeClaimInput & {
  id: unknown;
  total_amount: number;
};

export type CourtRulingInput = {
  ruling_type: CourtRulingType;
  ruling_number: string;
  ruled_at: string;
  summary?: string;
  submission_ids?: string[];
};
export type CourtRuling = CourtRulingInput & { id: unknown };

const CASE_ID = "bankruptcy_case:current";

function dateField(value: string | undefined, label: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`请核对${label}`);
  }
  return value;
}

export async function loadBankruptcyCase(conn: Pick<SurrealConn, "query">): Promise<BankruptcyCase | null> {
  const [entry] = await conn.query<BankruptcyCase>("SELECT * FROM bankruptcy_case:current;");
  return entry ?? null;
}

export async function saveBankruptcyCase(
  conn: SurrealConn,
  input: BankruptcyCaseInput,
  options: { expectedUpdatedAt?: DateTime; convertedAt?: string; conversionRulingNo?: string } = {},
): Promise<void> {
  const name = input.case_name.trim();
  if (!name || name.length > 256) throw new Error("请填写 1 至 256 字的案件名称");
  const data = {
    case_name: name,
    case_number: input.case_number?.trim() || undefined,
    court_name: input.court_name?.trim() || undefined,
    debtor_name: input.debtor_name?.trim() || undefined,
    administrator_name: input.administrator_name?.trim() || undefined,
    procedure_type: input.procedure_type,
    acceptance_date: dateField(input.acceptance_date, "裁定受理日"),
    filing_deadline: dateField(input.filing_deadline, "申报截止日"),
    reorg_plan_deadline: dateField(input.reorg_plan_deadline, "重整计划提交期限"),
    bankruptcy_declared_at: dateField(input.bankruptcy_declared_at, "宣告破产日"),
  };
  await conn.transaction(async (tx) => {
    const current = await loadBankruptcyCase(tx);
    if (current?.updated_at.toISOString() !== options.expectedUpdatedAt?.toISOString()) {
      throw new Error("案件主档已更新，请刷新后重新编辑");
    }
    const conversions = current?.procedure_conversions ?? [];
    if (current && current.procedure_type !== input.procedure_type) {
      const date = dateField(options.convertedAt, "程序转换日期");
      if (!date) throw new Error("改选程序时请填写转换日期");
      const rulingNo = options.conversionRulingNo?.trim();
      conversions.push({
        from: current.procedure_type, to: input.procedure_type, converted_at: date,
        ...(rulingNo && { ruling_number: rulingNo }),
      });
    }
    const saved = await tx.query(
      "UPSERT $id MERGE $data RETURN id;",
      { id: new StringRecordId(CASE_ID), data: { ...data, procedure_conversions: conversions.length ? conversions : undefined } },
    );
    if (saved.length !== 1) throw new Error("未能保存案件主档，请确认管理员权限");
  });
}

export function listEmployeeClaims(conn: Pick<SurrealConn, "query">): Promise<EmployeeClaim[]> {
  return conn.query<EmployeeClaim>("SELECT * FROM employee_claim ORDER BY employee_name, id;");
}

export async function saveEmployeeClaim(conn: SurrealConn, input: EmployeeClaimInput, id?: string): Promise<void> {
  const employeeName = input.employee_name.trim();
  if (!employeeName || employeeName.length > 256 || [input.wage_amount, input.compensation_amount]
    .some((value) => !Number.isSafeInteger(Math.round(value * 100)) || value < 0)) {
    throw new Error("请核对职工姓名、工资和补偿金额");
  }
  const wage = roundCents(input.wage_amount);
  const compensation = roundCents(input.compensation_amount);
  const data = {
    employee_name: employeeName,
    ...(input.identity_code !== undefined && { identity_code: input.identity_code.trim() || undefined }),
    wage_amount: wage,
    compensation_amount: compensation,
    total_amount: roundCents(wage + compensation),
    publicity_status: input.publicity_status,
    note: input.note?.trim() || undefined,
  };
  const saved = await conn.query(
    id ? "UPDATE $id MERGE $data RETURN id; /* redact */" : "CREATE employee_claim CONTENT $data RETURN id; /* redact */",
    { data, ...(id && { id: new StringRecordId(id) }) },
  );
  if (saved.length !== 1) throw new Error("未能保存职工债权，请确认管理员权限");
}

export function listCourtRulings(conn: Pick<SurrealConn, "query">): Promise<CourtRuling[]> {
  return conn.query<CourtRuling>("SELECT * FROM court_ruling ORDER BY ruled_at DESC, id DESC;");
}

export async function saveCourtRuling(
  conn: Pick<SurrealConn, "query">,
  input: CourtRulingInput,
  id?: string,
): Promise<void> {
  const rulingNumber = input.ruling_number.trim();
  const ruledAt = dateField(input.ruled_at, "裁定日期");
  if (!rulingNumber || rulingNumber.length > 256 || !ruledAt) throw new Error("请填写裁定文号和日期");
  const data = {
    ruling_type: input.ruling_type,
    ruling_number: rulingNumber,
    ruled_at: ruledAt,
    summary: input.summary?.trim() || undefined,
    ...(input.submission_ids && { submission_ids: input.submission_ids }),
  };
  const saved = await conn.query(
    id ? "UPDATE $id MERGE $data RETURN id;" : "CREATE court_ruling CONTENT $data RETURN id;",
    { data, ...(id && { id: new StringRecordId(id) }) },
  );
  if (saved.length !== 1) throw new Error("未能保存法院裁定，请确认管理员权限");
}
