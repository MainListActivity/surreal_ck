import { displayTimeZone } from "./date-format";

const DAY_MS = 86_400_000;
export const BANKRUPTCY_DEADLINE_STATUS_LABELS = {
  overdue: "已届期",
  urgent: "紧急",
  upcoming: "临近",
  ok: "未临近",
} as const;

export type BankruptcyDeadlineStatus = keyof typeof BANKRUPTCY_DEADLINE_STATUS_LABELS;
type CalendarInput = string | Date | null;

export type BankruptcyDeadlineFacts = {
  timeZone?: string;
  procedureType: "liquidation" | "reorganization" | "pre_reorganization" | "conciliation";
  acceptanceDate?: CalendarInput;
  filingDeadline?: CalendarInput;
  reorgOrderDate?: CalendarInput;
  reorgPlanDeadline?: CalendarInput;
  reorgPlanApproved?: boolean;
  lastDistributionNoticeDate?: CalendarInput;
  closureDate?: CalendarInput;
  hasOpenLitigationEscrow?: boolean;
  latestClaimsTablePublishedAt?: CalendarInput;
  firstMeetingDate?: CalendarInput;
};

export type BankruptcyDeadlineInput = BankruptcyDeadlineFacts & { referenceDate: Exclude<CalendarInput, null> };

export function isBankruptcyDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** 日期字段按原日历日解释，时间戳按案件时区归日，未设置时沿用北京时间。 */
export function bankruptcyCalendarDate(value?: CalendarInput, zone?: string): string | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? bankruptcyCalendarDate(value.toISOString(), zone) : undefined;
  if (!value) return;
  if (isBankruptcyDate(value)) return value;
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/iu.test(value) || !isBankruptcyDate(value.slice(0, 10))) return;
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return;
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone: displayTimeZone(zone) ?? "Asia/Shanghai" }).format(instant);
  return isBankruptcyDate(local) ? local : undefined;
}

function shiftDays(value: string | undefined, days: number): string | undefined {
  if (value) return new Date(Date.parse(`${value}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function shiftMonths(value: string | undefined, months: number): string | undefined {
  if (!value) return;
  const date = new Date(`${value}T00:00:00Z`);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months + 1);
  date.setUTCDate(0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return date.toISOString().slice(0, 10);
}

export function evaluateBankruptcyDeadlines(input: BankruptcyDeadlineInput) {
  const calendarDate = (value?: CalendarInput) => bankruptcyCalendarDate(value, input.timeZone);
  const reference = calendarDate(input.referenceDate);
  if (!reference) throw new Error("请填写有效的时限检查日期");
  const acceptance = calendarDate(input.acceptanceDate);
  const reorg = input.procedureType === "reorganization" || input.procedureType === "pre_reorganization";
  const reorgOrder = calendarDate(input.reorgOrderDate) ?? (input.procedureType === "reorganization" ? acceptance : undefined);
  const rules = [
    ["known-creditors-notice", "第14条", "通知已知债权人", shiftDays(acceptance, 25), "受理后 25 日内"],
    ["claims-filing", "第45条", "债权申报截止", calendarDate(input.filingDeadline), "以登记的申报截止日为准"],
    ["first-meeting-notice", "第63条", "第一次债权人会议通知", shiftDays(calendarDate(input.firstMeetingDate), -15), "会议召开前 15 日"],
    ["claims-table-review", "第58条", "债权表异议审查提示", shiftDays(calendarDate(input.latestClaimsTablePublishedAt), 15),
      "公布后 15 日为办案提醒。债权确认诉讼期限按相关司法解释自债权人会议核查结束起算。"],
    ["reorg-plan-draft", "第79条", "提交重整计划草案",
      reorg && !input.reorgPlanApproved ? calendarDate(input.reorgPlanDeadline) ?? shiftMonths(reorgOrder, 6) : undefined,
      input.reorgPlanDeadline ? "以登记的提交期限为准" : input.reorgOrderDate ? "裁定重整后 6 个月"
        : "未登记裁定重整日时，按受理日起 6 个月估算"],
    ["last-distribution-escrow", "第118条", "未受领分配额提存受领期",
      shiftMonths(calendarDate(input.lastDistributionNoticeDate), 2), "最后分配公告日起满 2 个月"],
    ["litigation-escrow", "第119条", "未决诉讼或仲裁提存保留期",
      input.hasOpenLitigationEscrow ? shiftMonths(calendarDate(input.closureDate), 24) : undefined, "破产程序终结日起满 2 年"],
  ] as const;
  return rules.flatMap(([key, article, label, dueDate, basis]) => {
    if (!dueDate) return [];
    const daysRemaining = (Date.parse(`${dueDate}T00:00:00Z`) - Date.parse(`${reference}T00:00:00Z`)) / DAY_MS;
    const status: BankruptcyDeadlineStatus = daysRemaining < 0 ? "overdue"
      : daysRemaining <= 3 ? "urgent" : daysRemaining <= 15 ? "upcoming" : "ok";
    return [{ key, article, label, dueDate, basis, daysRemaining, status }];
  });
}

export type BankruptcyDeadline = ReturnType<typeof evaluateBankruptcyDeadlines>[number];

export async function loadBankruptcyDeadlineFacts(conn: {
  query<T>(sql: string): Promise<T[]>;
}): Promise<BankruptcyDeadlineFacts | null> {
  const [facts] = await conn.query<BankruptcyDeadlineFacts & {
    schedule?: { first_meeting_date?: string; filing_deadline?: string };
  }>(`
    SELECT procedure_type AS procedureType, paper_zone AS timeZone, acceptance_date AS acceptanceDate, filing_deadline AS filingDeadline,
      (reorg_order_date ?? ((procedure_conversions ?? []).filter(|$entry| $entry.to = 'reorganization')).last().converted_at) AS reorgOrderDate,
      reorg_plan_deadline AS reorgPlanDeadline, last_distribution_notice_date AS lastDistributionNoticeDate,
      claims_table_published_date AS latestClaimsTablePublishedAt, first_meeting_date AS firstMeetingDate,
      IF first_meeting_date = NONE OR filing_deadline = NONE {
        IF session::ac() = NONE { fn::bankruptcy_deadline_schedule() }
        ELSE { api::invoke('/internal/bankruptcy-deadline-schedule', { method: 'post' }).body }
      } AS schedule,
      (SELECT VALUE ruled_at FROM court_ruling WHERE ruling_type = 'closure' ORDER BY ruled_at DESC LIMIT 1)[0] AS closureDate,
      (SELECT VALUE id FROM ONLY court_ruling WHERE ruling_type INSIDE ['reorg_approval', 'reorg_cramdown'] LIMIT 1) != NONE AS reorgPlanApproved,
      (SELECT VALUE id FROM ONLY distribution_batch_item WHERE disposition = 'escrow_litigation'
        AND payout_status INSIDE ['pending', 'escrowed'] AND allocated_amount > 0 LIMIT 1) != NONE AS hasOpenLitigationEscrow
    FROM bankruptcy_case:current; /* redact */`);
  if (!facts) return null;
  const { schedule, ...dates } = facts;
  return {
    ...dates,
    firstMeetingDate: dates.firstMeetingDate ?? schedule?.first_meeting_date,
    filingDeadline: dates.filingDeadline ?? schedule?.filing_deadline,
  };
}
