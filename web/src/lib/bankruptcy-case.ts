import { browserCaseZone, calendarConfirmation, caseZone, type CalendarConfirmation } from "./case-calendar";
import { DateTime, StringRecordId } from "surrealdb";
import type { EmployeeClaimPublicityStatus } from "@surreal-ck/shared/claims-portal";
import { roundCents } from "@surreal-ck/shared/claims-interest";
import { centsToYuan, toCents } from "@surreal-ck/shared/claims-distribution";
import { isBankruptcyDate } from "@surreal-ck/shared/bankruptcy-deadlines";
import {
  fixed4ToNumber, parseReorgGroupSummary, REORG_VOTING_GROUP_KEYS, scaleFixed4,
  type EmployeeOfflineBallot, type ReorgVotingGroupKey,
} from "@surreal-ck/shared/roster-polls";
import { isReorgProcedure, type ReorgDepositDisposition, type ReorgInvestorInput } from "./reorg-execution";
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
  conciliation_to_liquidation: "终止和解并宣告破产",
  distribution_approval: "认可分配方案",
  closure: "终结破产程序",
} as const;
export type CourtRulingType = keyof typeof COURT_RULING_LABELS;

export type BankruptcyCaseInput = {
  paper_zone?: string;
  case_name: string;
  case_number?: string;
  court_name?: string;
  debtor_name?: string;
  administrator_name?: string;
  procedure_type: CaseProcedure;
  acceptance_date?: string;
  filing_deadline?: string;
  reorg_plan_deadline?: string;
  reorg_order_date?: string;
  first_meeting_date?: string;
  claims_table_published_date?: string;
  last_distribution_notice_date?: string;
  court_approved_remuneration?: number;
  bankruptcy_declared_at?: string;
  require_partner_approval?: boolean;
  supplement_fee_standard?: string;
};

type SnapshotEmployeeVote = Partial<EmployeeOfflineBallot> & { meeting_title: string; poll_id?: string };

type SnapshotInvestor = Pick<ReorgInvestorInput, "investor_name" | "status" | "deposit_amount" | "deposit_disposition_note"> & {
  deposit_disposition: ReorgDepositDisposition;
  deposit_disposition_amount: number;
  linked_estate_asset_id?: string;
};

export type ReorgConversionSnapshot = {
  captured_at: string;
  group_summaries: {
    groups: { group: ReorgVotingGroupKey; creditor_count: number; total_amount: number }[];
    publicized_employee_claim_count: number;
    publicized_employee_claim_amount: number;
  };
  offline_employee_votes: SnapshotEmployeeVote[];
  meetings_summary: { title: string; scheduled_at: string; status: "open" | "closed"; ended_at?: string }[];
  investor_deposits: {
    count: number;
    total_amount: number;
    forfeited_amount: number;
    status_counts: Partial<Record<ReorgInvestorInput["status"], number>>;
    entries: SnapshotInvestor[];
  };
};

export type ProcedureConversion = {
  from: CaseProcedure;
  to: CaseProcedure;
  converted_at: string;
  ruling_number?: string;
  reorg_snapshot?: ReorgConversionSnapshot;
};

export type BankruptcyCase = BankruptcyCaseInput & {
  currency_code?: string;
  updated_at: DateTime;
  procedure_conversions?: ProcedureConversion[];
  reorg_supervision_report?: string;
};

export type EmployeeClaimInput = {
  employee_name: string;
  identity_code?: string;
  wage_amount: number;
  compensation_amount: number;
  publicity_status: EmployeeClaimPublicityStatus;
  note?: string;
  account_name?: string;
  bank_name?: string;
  account_number?: string;
  bank_code?: string;
};

export type EmployeeClaim = EmployeeClaimInput & {
  id: unknown;
  total_amount: number;
  roster_id?: unknown;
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

export function liquidationConversionRuling(procedure: CaseProcedure): CourtRulingType | undefined {
  if (procedure === "conciliation") return "conciliation_to_liquidation";
  if (isReorgProcedure(procedure)) return "reorg_to_liquidation";
}

export function isReorgLiquidationConversion(conversion: ProcedureConversion): boolean {
  return conversion.to === "liquidation" && isReorgProcedure(conversion.from);
}

function dateField(value: string | undefined, label: string): string | undefined {
  if (!value) return undefined;
  if (!isBankruptcyDate(value)) throw new Error(`请核对${label}`);
  return value;
}

export async function loadBankruptcyCase(conn: Pick<SurrealConn, "query">): Promise<BankruptcyCase | null> {
  const [entry] = await conn.query<BankruptcyCase>("SELECT * FROM bankruptcy_case:current; /* redact */");
  return entry ?? null;
}

export async function loadLatestPublishedFilingAnnouncement(conn: Pick<SurrealConn, "query">) {
  const [entry] = await conn.query<{ id: StringRecordId; filing_deadline?: string }>(`SELECT filing_deadline, published_at, id
    FROM creditor_announcement WHERE status = 'published' AND category INSIDE ['acceptance', 'correction']
    ORDER BY published_at DESC, id DESC LIMIT 1; /* redact */`);
  return entry ?? null;
}

// 门户还可能展示置顶公告的截止日。核对全部已公布日期，避免只覆盖最新更正。
export async function publishedCalendarDates(conn: Pick<SurrealConn, "query">) {
  return conn.query<{ notice: string; deadline: string }>(`SELECT <string>id AS notice, filing_deadline AS deadline
    FROM creditor_announcement WHERE status = 'published' AND filing_deadline != NONE
    ORDER BY notice; /* redact */`);
}

export async function saveBankruptcyCase(
  conn: SurrealConn,
  input: BankruptcyCaseInput,
  options: { confirmed?: CalendarConfirmation; expectedUpdatedAt?: DateTime; convertedAt?: string; conversionRulingNo?: string } = {},
): Promise<void> {
  const name = input.case_name.trim();
  if (!name || name.length > 256) throw new Error("请填写 1 至 256 字的案件名称");
  const supplementFee = input.supplement_fee_standard?.trim() || undefined;
  if (supplementFee && supplementFee.length > 500) throw new Error("请填写 500 字以内的补充申报审查费标准");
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
    ...("reorg_order_date" in input && { reorg_order_date: dateField(input.reorg_order_date, "裁定重整日") }),
    ...("first_meeting_date" in input && { first_meeting_date: dateField(input.first_meeting_date, "第一次债权人会议日期") }),
    ...("claims_table_published_date" in input && { claims_table_published_date: dateField(input.claims_table_published_date, "最近债权表公布日") }),
    ...("last_distribution_notice_date" in input && { last_distribution_notice_date: dateField(input.last_distribution_notice_date, "最后分配公告日") }),
    ...("court_approved_remuneration" in input && {
      court_approved_remuneration: input.court_approved_remuneration === undefined ? undefined
        : centsToYuan(toCents(input.court_approved_remuneration, "法院核定管理人报酬")),
    }),
    ...(input.require_partner_approval !== undefined && {
      require_partner_approval: input.require_partner_approval,
    }),
    ...("supplement_fee_standard" in input && { supplement_fee_standard: supplementFee }),
  };
  await conn.transaction(async (tx) => {
    const current = await loadBankruptcyCase(tx);
    if (current?.updated_at.toISOString() !== options.expectedUpdatedAt?.toISOString()) {
      throw new Error("案件主档已更新，请刷新后重新编辑");
    }
    const zone = input.paper_zone ? caseZone(input.paper_zone) : current ? current.paper_zone : browserCaseZone();
    const changed = zone && zone !== current?.paper_zone;
    const confirmation = changed ? calendarConfirmation(current?.paper_zone, zone, await publishedCalendarDates(tx)) : undefined;
    if (confirmation && (confirmation.previous !== options.confirmed?.previous || confirmation.zone !== options.confirmed.zone
      || JSON.stringify(confirmation.notices) !== JSON.stringify(options.confirmed.notices))) {
      throw new Error("请重新确认公告截止时间的变化");
    }
    let conversion: ProcedureConversion | undefined;
    if (current && current.procedure_type !== input.procedure_type) {
      if (input.procedure_type === "liquidation" && liquidationConversionRuling(current.procedure_type)) {
        throw new Error("请通过宣告破产裁定办理转清算");
      }
      const date = dateField(options.convertedAt, "程序转换日期");
      if (!date) throw new Error("改选程序时请填写转换日期");
      const rulingNo = options.conversionRulingNo?.trim();
      conversion = {
        from: current.procedure_type, to: input.procedure_type, converted_at: date,
        ...(rulingNo && { ruling_number: rulingNo }),
      };
    }
    const saved = await tx.query(
      "UPSERT $id MERGE $data RETURN id; /* redact */",
      { id: new StringRecordId(CASE_ID), data: {
        ...data, ...(changed && { paper_zone: zone, zone_confirmation: confirmation }), ...(conversion && { procedure_conversions: [...(current?.procedure_conversions ?? []), conversion] }),
      } },
    );
    if (saved.length !== 1) throw new Error("未能保存案件主档，请确认管理员权限");
  }, { retryConflicts: true });
}

type SnapshotMeeting = {
  title: string;
  scheduled_at: DateTime;
  ended_at?: DateTime;
  status: "open" | "closed";
  voting_settings?: {
    employeeOfflineBallots?: Record<string, EmployeeOfflineBallot>;
    offline_employee_vote?: Partial<EmployeeOfflineBallot> & {
      document_no?: string; approve_count?: number; approve_amount?: number;
      non_approve_count?: number; non_approve_amount?: number;
    };
  };
};

async function captureReorgSnapshot(tx: Pick<SurrealConn, "query">, capturedAt: string): Promise<ReorgConversionSnapshot> {
  const [roster, employees, meetings, investors] = await Promise.all([
    tx.query<{ reorg_group_summary: string }>(`SELECT reorg_group_summary FROM creditor_roster
      WHERE reorg_group_summary != NONE; /* redact */`),
    tx.query<{ total_amount: number }>("SELECT total_amount FROM employee_claim WHERE publicity_status != 'draft'; /* redact */"),
    tx.query<SnapshotMeeting>(`SELECT title, scheduled_at, ended_at, status, voting_settings FROM roster_meeting
      WHERE status = 'closed' OR scheduled_at <= $captured ORDER BY scheduled_at, id; /* redact */`, { captured: new DateTime(capturedAt) }),
    tx.query<ReorgInvestorInput>(`SELECT investor_name, status, deposit_amount, deposit_disposition,
      deposit_disposition_amount, deposit_disposition_note, linked_estate_asset_id FROM reorg_investor ORDER BY investor_name, id; /* redact */`),
  ]);
  const groupTotals = new Map<ReorgVotingGroupKey, { count: number; amount: bigint }>();
  for (const row of roster) {
    const shares = parseReorgGroupSummary(row.reorg_group_summary);
    for (const group of REORG_VOTING_GROUP_KEYS) {
      const share = shares[group];
      if (share === undefined) continue;
      const total = groupTotals.get(group) ?? { count: 0, amount: 0n };
      groupTotals.set(group, { count: total.count + 1, amount: total.amount + scaleFixed4(share) });
    }
  }
  const statusCounts: ReorgConversionSnapshot["investor_deposits"]["status_counts"] = {};
  let deposits = 0;
  let forfeited = 0;
  const entries = investors.map((row): SnapshotInvestor => {
    deposits += toCents(row.deposit_amount);
    statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
    const disposition = row.deposit_disposition ?? "held";
    const amount = toCents(row.deposit_disposition_amount ?? 0);
    if (disposition === "forfeited_to_estate") forfeited += amount;
    return {
      investor_name: row.investor_name, status: row.status, deposit_amount: row.deposit_amount,
      deposit_disposition: disposition, deposit_disposition_amount: centsToYuan(amount),
      deposit_disposition_note: row.deposit_disposition_note,
      linked_estate_asset_id: row.linked_estate_asset_id?.toString(),
    };
  });
  return {
    captured_at: capturedAt,
    group_summaries: {
      groups: REORG_VOTING_GROUP_KEYS.flatMap((group) => {
        const total = groupTotals.get(group);
        return total ? [{ group, creditor_count: total.count, total_amount: fixed4ToNumber(total.amount) }] : [];
      }),
      publicized_employee_claim_count: employees.length,
      publicized_employee_claim_amount: centsToYuan(employees.reduce((sum, row) => sum + toCents(row.total_amount), 0)),
    },
    offline_employee_votes: meetings.flatMap(({ title, voting_settings: settings }): SnapshotEmployeeVote[] => {
      const ballots = Object.entries(settings?.employeeOfflineBallots ?? {}).map(([pollId, ballot]) => ({
        ...ballot, meeting_title: title, poll_id: pollId,
      }));
      const offline = settings?.offline_employee_vote;
      return offline ? [...ballots, {
        meeting_title: title, reference: offline.reference ?? offline.document_no,
        approveCount: offline.approveCount ?? offline.approve_count, approveAmount: offline.approveAmount ?? offline.approve_amount,
        nonApproveCount: offline.nonApproveCount ?? offline.non_approve_count,
        nonApproveAmount: offline.nonApproveAmount ?? offline.non_approve_amount,
      }] : ballots;
    }),
    meetings_summary: meetings.map((row) => ({
      title: row.title, status: row.status, scheduled_at: row.scheduled_at.toISOString(), ended_at: row.ended_at?.toISOString(),
    })),
    investor_deposits: { count: entries.length, total_amount: centsToYuan(deposits), forfeited_amount: centsToYuan(forfeited), status_counts: statusCounts, entries },
  };
}

export async function convertCaseToLiquidation(
  conn: SurrealConn,
  expected: BankruptcyCase,
  ruling: Pick<CourtRulingInput, "ruling_number" | "ruled_at" | "summary">,
  updateCaseName = true,
): Promise<void> {
  const rulingType = liquidationConversionRuling(expected.procedure_type);
  if (!rulingType) throw new Error("请确认当前案件处于重整、预重整或和解程序");
  const number = ruling.ruling_number.trim();
  const date = dateField(ruling.ruled_at, "裁定日期");
  if (!number || number.length > 256 || !date) throw new Error("请填写裁定文号和日期");

  const capturedAt = new Date().toISOString();
  await conn.transaction(async (tx) => {
    const current = await loadBankruptcyCase(tx);
    if (current?.procedure_type === "liquidation" && current.procedure_conversions?.some((conversion) =>
      conversion.from === expected.procedure_type && conversion.to === "liquidation"
      && conversion.ruling_number === number && conversion.converted_at === date)) return;
    if (!current || current.procedure_type !== expected.procedure_type
      || current.updated_at.toISOString() !== expected.updated_at.toISOString()) {
      throw new Error("案件主档已更新，请刷新后重新登记裁定");
    }
    if (current.acceptance_date && date < current.acceptance_date) throw new Error("裁定日期应在受理日或之后");

    const snapshot = rulingType === "reorg_to_liquidation" ? await captureReorgSnapshot(tx, capturedAt) : undefined;
    await saveCourtRuling(tx, { ...ruling, ruling_type: rulingType, ruling_number: number, ruled_at: date });
    const conversions: ProcedureConversion[] = [...(current.procedure_conversions ?? []), {
      from: current.procedure_type, to: "liquidation", converted_at: date, ruling_number: number,
      ...(snapshot && { reorg_snapshot: snapshot }),
    }];
    const saved = await tx.query(`UPDATE bankruptcy_case:current SET procedure_type = 'liquidation',
      bankruptcy_declared_at = $date, procedure_conversions = $conversions, case_name = $name
      WHERE updated_at = $updated RETURN id; /* redact */`, {
      date, conversions, updated: expected.updated_at,
      name: updateCaseName ? current.case_name.replace(/(?:破产)?(?:预重整|重整|和解)/gu, "破产清算") : current.case_name,
    });
    if (saved.length !== 1) throw new Error("未能保存案件主档，请确认管理员权限");
  }, { retryConflicts: true });
}

export function listEmployeeClaims(conn: Pick<SurrealConn, "query">): Promise<EmployeeClaim[]> {
  return conn.query<EmployeeClaim>(`SELECT *, (SELECT VALUE id FROM ONLY creditor_roster
    WHERE employee_claim_id = $parent.id LIMIT 1) AS roster_id
    FROM employee_claim ORDER BY employee_name, id; /* redact */`);
}

export async function saveEmployeeClaim(conn: SurrealConn, input: EmployeeClaimInput, id?: string): Promise<void> {
  const employeeName = input.employee_name.trim();
  if (!employeeName || employeeName.length > 256 || [input.wage_amount, input.compensation_amount]
    .some((value) => !Number.isSafeInteger(Math.round(value * 100)) || value < 0)) {
    throw new Error("请核对职工姓名、工资和补偿金额");
  }
  const wage = roundCents(input.wage_amount);
  const compensation = roundCents(input.compensation_amount);
  const accountName = input.account_name?.trim();
  const bankName = input.bank_name?.trim();
  const accountNumber = input.account_number?.replace(/\s/gu, "");
  const bankCode = input.bank_code?.trim();
  if ((accountName || bankName || accountNumber || bankCode)
    && (!accountName || !bankName || !accountNumber || !/^\d{5,32}$/u.test(accountNumber)
      || (bankCode && !/^\d{12}$/u.test(bankCode)))) {
    throw new Error("请填写收款户名、开户行、银行账号及可选的 12 位联行号");
  }
  const data = {
    employee_name: employeeName,
    ...(input.identity_code !== undefined && { identity_code: input.identity_code.trim() || undefined }),
    wage_amount: wage,
    compensation_amount: compensation,
    total_amount: roundCents(wage + compensation),
    publicity_status: input.publicity_status,
    note: input.note?.trim() || undefined,
    account_name: accountName || undefined,
    bank_name: bankName || undefined,
    account_number: accountNumber || undefined,
    bank_code: bankCode || undefined,
  };
  const saved = await conn.query(
    id ? "UPDATE $id MERGE $data RETURN id; /* redact */" : "CREATE employee_claim CONTENT $data RETURN id; /* redact */",
    { data, ...(id && { id: new StringRecordId(id) }) },
  );
  if (saved.length !== 1) throw new Error("未能保存职工债权，请确认管理员权限");
}

export async function syncEmployeeClaimsToRoster(conn: SurrealConn): Promise<number> {
  return conn.transaction(async (tx) => {
    const employees = await listEmployeeClaims(tx);
    let synced = 0;
    for (const employee of employees) {
      const eligible = employee.publicity_status === "publicized" || employee.publicity_status === "confirmed";
      if (!eligible && !employee.roster_id) continue;
      const id = new StringRecordId(String(employee.id));
      const [roster] = await tx.query<{ id: unknown }>(`
        UPSERT type::record("creditor_roster", "employee_" + crypto::sha256(<string>$employee)) SET
          employee_claim_id = $employee, subject_type = "person", name = $employee.employee_name,
          identity_code = "EMPLOYEE-" + crypto::sha256(<string>$employee),
          voting_weight = 0, reorg_group_summary = $summary, change_source = "sync"
        RETURN id; /* redact */`, {
        employee: id, summary: eligible ? `职工债权 ${employee.total_amount.toFixed(2)}` : undefined,
      });
      if (!roster) throw new Error("未能同步职工债权，请确认管理员权限");
      const rosterId = new StringRecordId(String(roster.id));
      if (eligible && employee.account_name && employee.bank_name && employee.account_number) {
        const [account] = await tx.query(`
          INSERT INTO creditor_payout_account {
            roster_id: $roster, account_name: $employee.account_name, bank_name: $employee.bank_name,
            account_number: $employee.account_number, bank_code: $employee.bank_code
          }
          ON DUPLICATE KEY UPDATE account_name = $employee.account_name, bank_name = $employee.bank_name,
            account_number = $employee.account_number, bank_code = $employee.bank_code RETURN id; /* redact */`,
        { roster: rosterId, employee: id });
        if (!account) throw new Error("未能同步职工收款账户，请确认管理员权限");
      } else {
        await tx.query("DELETE creditor_payout_account WHERE roster_id = $roster RETURN NONE;", { roster: rosterId });
      }
      if (eligible) synced += 1;
    }
    return synced;
  }, { retryConflicts: true });
}

export function listCourtRulings(conn: Pick<SurrealConn, "query">): Promise<CourtRuling[]> {
  return conn.query<CourtRuling>("SELECT * FROM court_ruling ORDER BY ruled_at DESC, id DESC; /* redact */");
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
    id ? "UPDATE $id MERGE $data RETURN id; /* redact */" : "CREATE court_ruling CONTENT $data RETURN id; /* redact */",
    { data, ...(id && { id: new StringRecordId(id) }) },
  );
  if (saved.length !== 1) throw new Error("未能保存法院裁定，请确认管理员权限");
}
