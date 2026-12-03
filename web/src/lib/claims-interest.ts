// 债权对账 · 利息重算接口（管理人浏览器直连）。
// 只读 claim_submission 申报行与固定规则版本；每次重算向 interest_calculation
// 追加一条不可变快照（表 PERMISSIONS 对记录会话禁 update/delete）。
// 计算失败返回明确错误且不写任何行；绝不改 creditor_roster / enterprise_ledger。

import { DateTime, StringRecordId } from "surrealdb";
import {
  calculateInterest,
  INTEREST_RULES_VERSION_V1,
  roundCents,
  type CalculatedInterestSegment,
  type ClaimsInterestErrorCode,
  type ClaimsInterestResult,
} from "@surreal-ck/shared/claims-interest";
import type { ClaimItem } from "@surreal-ck/shared/claims-portal";
import type { SurrealConn } from "./surreal";

export type ClaimSubmissionRow = {
  id: unknown;
  claim_items?: ClaimItem[] | null;
  principal?: unknown;
  rate_segments?: unknown;
  interest_start?: unknown;
  interest_end?: unknown;
  interest_method?: unknown;
  penalty?: unknown;
  acceptance_date?: string;
};

export type InterestCalculationRow = {
  id: unknown;
  submission_id: unknown;
  rule_version: string;
  inputs: Record<string, unknown>;
  segments: Array<Record<string, unknown>>;
  days_total: number;
  total_interest: number;
  penalty_amount: number;
  total_amount: number;
  calculated_at: DateTime;
};

export type RecalculateFailure = {
  ok: false;
  error: { code: ClaimsInterestErrorCode | "submission-not-found" | "no-positive-claim-items" | "amount-out-of-range"; message: string; item_index?: number; item_title?: string };
};

export type RecalculateResult =
  | { ok: true; calculation_id: string; result: Extract<ClaimsInterestResult, { ok: true }> }
  | RecalculateFailure;

export type InterestOverrides = {
  interestStartOverride?: string;
  interestEndOverride?: string;
  annualRateOverride?: number;
};

function toDayIso(value: unknown): string | null {
  if (value instanceof DateTime) return value.toDate().toISOString().slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) return null;
    const day = new Date(ms).toISOString().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/u.test(value) && day !== value ? null : day;
  }
  return null;
}

export function capInterestEnd(end: string | null, acceptanceDate: string | null): string | null {
  return acceptanceDate && (!end || end > acceptanceDate) ? acceptanceDate : end;
}

function adjustRateSegments(segments: unknown, start: string, end: string, useSingleRate = true): unknown {
  if (!Array.isArray(segments)) return segments;
  return segments.flatMap((value: unknown, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [value];
    const segment = value as Record<string, unknown>;
    if (useSingleRate && segments.length === 1) return [{ ...segment, start, end }];
    const originalStart = toDayIso(segment.start);
    const openEnd = index === segments.length - 1 && (segment.end == null || segment.end === "");
    const originalEnd = openEnd ? end : toDayIso(segment.end);
    if (!originalStart || !originalEnd || originalStart >= originalEnd) return [segment];
    const clippedStart = originalStart < start ? start : originalStart;
    const clippedEnd = originalEnd > end ? end : originalEnd;
    return clippedStart < clippedEnd ? [{ ...segment, start: clippedStart, end: clippedEnd }] : [];
  });
}

function readSubmissionForInterest(conn: SurrealConn, submission: StringRecordId) {
  return conn.query<ClaimSubmissionRow>(
    `SELECT id, claim_items, principal, rate_segments, interest_start, interest_end, interest_method, penalty,
       bankruptcy_case:current.acceptance_date AS acceptance_date
     FROM $submission;`,
    { submission },
  );
}

/**
 * 对一条债权人申报重算利息并保存快照。
 * 失败场景（缺起止日、空分段、截止日不晚于起息日等）返回错误，不落库。
 */
export async function recalculateSubmission(
  conn: SurrealConn,
  submissionId: string,
  overrides: InterestOverrides = {},
): Promise<RecalculateResult> {
  const submission = new StringRecordId(submissionId);
  const [row] = await readSubmissionForInterest(conn, submission);
  if (!row) {
    return { ok: false, error: { code: "submission-not-found", message: `claim_submission ${submissionId} 不存在` } };
  }

  const start = overrides.interestStartOverride || (toDayIso(row.interest_start) ?? row.interest_start);
  const requestedEnd = overrides.interestEndOverride || (toDayIso(row.interest_end) ?? row.interest_end);
  const startDay = toDayIso(start);
  const requestedEndDay = toDayIso(requestedEnd);
  const acceptanceDate = toDayIso(row.acceptance_date);
  const end = requestedEnd && !requestedEndDay ? requestedEnd : capInterestEnd(requestedEndDay, acceptanceDate);
  const endDay = toDayIso(end);
  let rateSegments = row.rate_segments;
  if (overrides.annualRateOverride !== undefined) {
    rateSegments = [{ start, end, annual_rate: overrides.annualRateOverride }];
  } else if (startDay && endDay && (overrides.interestStartOverride || overrides.interestEndOverride || endDay !== requestedEndDay)) {
    rateSegments = adjustRateSegments(rateSegments, startDay, endDay);
  }

  const result = calculateInterest({
    principal: row.principal,
    rate_segments: rateSegments,
    interest_start: startDay ?? start,
    interest_end: endDay ?? end,
    interest_method: row.interest_method,
    penalty: row.penalty,
  });
  if (!result.ok) return result;

  const created = await conn.createRecord<InterestCalculationRow>("interest_calculation", {
    submission_id: submission,
    rule_version: result.rule_version,
    inputs: {
      principal: result.principal,
      rate_segments: Array.isArray(rateSegments) ? rateSegments : [],
      interest_start: result.interest_start,
      interest_end: result.interest_end,
      interest_method: result.interest_method,
      penalty: row.penalty ?? null,
      ...(acceptanceDate && { acceptance_date: acceptanceDate }),
      ...(overrides.interestStartOverride && { interest_start_override: overrides.interestStartOverride }),
      ...(overrides.interestEndOverride && { interest_end_override: overrides.interestEndOverride }),
      ...(overrides.annualRateOverride !== undefined && { annual_rate_override: overrides.annualRateOverride }),
    },
    segments: result.segments,
    days_total: result.days_total,
    total_interest: result.total_interest,
    penalty_amount: result.penalty_amount,
    total_amount: result.total_amount,
    calculated_at: new DateTime(new Date()),
  });

  return { ok: true, calculation_id: String(created.id), result };
}

export type ItemInterestOverride = { start?: string; end?: string; annualRate?: number };
type CalculatedClaimItem = Pick<ClaimItem, "title" | "nature"> & {
  item_index: number; principal: number; start: string; end: string;
  days_total: number; annual_rate: number | null; total_interest: number;
};
export type RecalculateItemsResult = RecalculateFailure | {
  ok: true; calculation_id: string; items: CalculatedClaimItem[]; total_interest: number;
};

const itemInterestErrorLabels: Record<ClaimsInterestErrorCode, string> = {
  "missing-interest-start": "请填写起息日",
  "missing-interest-end": "请填写止息日或在案件主档登记受理日",
  "invalid-interest-start": "起息日无效",
  "invalid-interest-end": "止息日无效",
  "interest-end-not-after-start": "止息日须晚于起息日",
  "invalid-principal": "本金无效",
  "empty-rate-segments": "请填写适用年利率",
  "invalid-rate-segment": "分段利率或日期无效",
  "rate-segments-not-contiguous": "计息分段须连续",
  "rate-segments-window-mismatch": "计息分段须覆盖整个计息区间",
  "unsupported-interest-method": "请选择单利计息",
  "invalid-penalty": "违约金金额无效",
};

/** 按申报明细顺序重算，所有正本金分项成功后才追加快照。 */
export async function recalculateSubmissionItems(
  conn: SurrealConn,
  submissionId: string,
  itemOverrides: Readonly<Record<number, ItemInterestOverride>> = {},
): Promise<RecalculateItemsResult> {
  const submission = new StringRecordId(submissionId);
  const [row] = await readSubmissionForInterest(conn, submission);
  if (!row) return { ok: false, error: { code: "submission-not-found", message: "未找到申报记录" } };

  const acceptanceDate = toDayIso(row.acceptance_date);
  const items: CalculatedClaimItem[] = [];
  const segments: (CalculatedInterestSegment & { item_index: number; item_title: string })[] = [];
  const inputs: (CalculatedClaimItem & { overrides: ItemInterestOverride; penalty_amount: number })[] = [];
  let itemPenalty = 0;
  let hasItemPenalty = false;
  for (const [index, item] of (row.claim_items ?? []).entries()) {
    const override = itemOverrides[index] ?? {};
    const { title, nature, principal } = item;
    hasItemPenalty ||= item.penalty != null;
    const failure = (code: RecalculateFailure["error"]["code"], message: string): RecalculateFailure => ({
      ok: false, error: { code, message: `第 ${index + 1} 笔债权${title ? `「${title}」` : ""}：${message}`,
        item_index: index, item_title: title },
    });
    if (principal == null || principal <= 0) {
      itemPenalty += item.penalty ?? 0;
      continue;
    }
    const start = override.start ?? item.interest_start ?? toDayIso(row.interest_start) ?? row.interest_start;
    const requestedEnd = override.end ?? item.interest_end ?? toDayIso(row.interest_end) ?? row.interest_end;
    const startDay = toDayIso(start);
    const requestedEndDay = toDayIso(requestedEnd);
    const end = requestedEnd && !requestedEndDay ? requestedEnd : capInterestEnd(requestedEndDay, acceptanceDate);
    const endDay = toDayIso(end);
    const singleRate = override.annualRate ?? (item.rate_segments == null ? item.annual_rate : undefined);
    const sourceSegments = item.rate_segments ?? row.rate_segments;
    const rateSegments = singleRate != null ? [{ start: startDay ?? start, end: endDay ?? end, annual_rate: singleRate }]
      : startDay && endDay ? adjustRateSegments(sourceSegments, startDay, endDay, item.rate_segments == null) : sourceSegments;
    const result = calculateInterest({
      principal, rate_segments: rateSegments, interest_start: startDay ?? start, interest_end: endDay ?? end,
      interest_method: row.interest_method, penalty: item.penalty,
    });
    if (!result.ok) return failure(result.error.code, itemInterestErrorLabels[result.error.code]);
    if (!Number.isFinite(result.total_amount)) return failure("amount-out-of-range", "重算金额超出可处理范围");

    const firstRate = result.segments[0].annual_rate;
    const output = {
      item_index: index, title, nature, principal, start: result.interest_start, end: result.interest_end,
      days_total: result.days_total, annual_rate: result.segments.every((segment) => segment.annual_rate === firstRate) ? firstRate : null,
      total_interest: result.total_interest,
    };
    items.push(output);
    inputs.push({ ...output, overrides: override, penalty_amount: result.penalty_amount });
    segments.push(...result.segments.map((segment) => ({ ...segment, item_index: index, item_title: title })));
    itemPenalty += result.penalty_amount;
  }
  if (!items.length) return { ok: false, error: { code: "no-positive-claim-items", message: "申报中没有本金大于 0 的分项" } };

  const totalInterest = roundCents(items.reduce((sum, item) => sum + item.total_interest, 0));
  const penaltyAmount = roundCents(hasItemPenalty ? itemPenalty : typeof row.penalty === "number" ? row.penalty : 0);
  const totalAmount = roundCents(totalInterest + penaltyAmount);
  if (!Number.isFinite(totalAmount)) return { ok: false, error: { code: "amount-out-of-range", message: "重算金额合计超出可处理范围" } };
  const created = await conn.createRecord<InterestCalculationRow>("interest_calculation", {
    submission_id: submission,
    rule_version: INTEREST_RULES_VERSION_V1,
    inputs: { mode: "per_item", acceptance_date: acceptanceDate, items: inputs },
    segments,
    days_total: items.reduce((sum, item) => sum + item.days_total, 0),
    total_interest: totalInterest,
    penalty_amount: penaltyAmount,
    total_amount: totalAmount,
    calculated_at: new DateTime(new Date()),
  });
  return { ok: true, calculation_id: String(created.id), items, total_interest: totalInterest };
}

/** 对账视图读取某条申报的历次重算快照（新→旧），历史行保持写入时的规则版本与分段。 */
export async function listInterestCalculations(
  conn: SurrealConn,
  submissionId: string,
): Promise<InterestCalculationRow[]> {
  return conn.query<InterestCalculationRow>(
    `SELECT id, submission_id, rule_version, inputs, segments,
            days_total, total_interest, penalty_amount, total_amount, calculated_at
     FROM interest_calculation
     WHERE submission_id = $submission
     ORDER BY calculated_at DESC;`,
    { submission: new StringRecordId(submissionId) },
  );
}

export type ClaimSubmissionListItem = {
  id: string;
  identity_code: string;
  status: string;
  principal: number | null;
  submitted_at: string | null;
  interest_start?: string | null;
  interest_end?: string | null;
};

/** 管理人对账入口：列出全部申报行（只读 claim_submission）。 */
export async function listClaimSubmissions(conn: SurrealConn): Promise<ClaimSubmissionListItem[]> {
  const rows = await conn.query<ClaimSubmissionRow & { identity_code?: unknown; status?: unknown; submitted_at?: unknown; created_at?: unknown }>(
    `SELECT id, identity_code, status, principal, interest_start, interest_end, submitted_at, created_at
     FROM claim_submission
     ORDER BY created_at DESC;`,
  );
  return rows.flatMap((row) => {
    const id = typeof row.id === "string" ? row.id : row.id ? String(row.id) : "";
    if (!id) return [];
    const submittedAt = row.submitted_at instanceof DateTime
      ? row.submitted_at.toDate().toISOString()
      : typeof row.submitted_at === "string" ? row.submitted_at : null;
    return [{
      id,
      identity_code: typeof row.identity_code === "string" ? row.identity_code : "",
      status: typeof row.status === "string" ? row.status : "unknown",
      principal: typeof row.principal === "number" ? row.principal : null,
      submitted_at: submittedAt,
      interest_start: toDayIso(row.interest_start),
      interest_end: toDayIso(row.interest_end),
    }];
  });
}

/**
 * 债权人门户「分段利率 JSON」输入解析：留空返回 null（走单段简表），
 * 非法 JSON / 非数组 / 空数组返回错误——原始值直传服务端，形状由引擎在校验时报具体错误。
 */
export function parseRateSegmentsJson(
  text: string,
): { ok: true; segments: Array<Record<string, unknown>> | null } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, segments: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "分段利率 JSON 无法解析" };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: "分段利率必须是 JSON 数组" };
  if (parsed.length === 0) return { ok: false, error: "分段利率数组不能为空" };
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "分段利率数组元素必须是对象" };
    }
  }
  return { ok: true, segments: parsed as Array<Record<string, unknown>> };
}

/** 跳过旧门户写入的无起止日的默认分段。 */
export function hasCompleteClaimRateSegment(segment: Record<string, unknown>): segment is Record<string, unknown> & { annual_rate: number } {
  return typeof segment.annual_rate === "number" && Number.isFinite(segment.annual_rate)
    && toDayIso(segment.start) !== null && toDayIso(segment.end) !== null;
}

type PortalInterestFields = {
  rate_segments?: Array<Record<string, unknown>>;
  interest_start: string | null;
  interest_end: string | null;
  interest_method: "simple" | null;
};

export function buildPortalInterestDraft(input: {
  annualRate?: number;
  start: string;
  end: string;
  segmentsJson: string;
}): { ok: true; fields: PortalInterestFields } | { ok: false; error: string } {
  const parsed = parseRateSegmentsJson(input.segmentsJson);
  if (!parsed.ok) return parsed;
  if (!parsed.segments && input.annualRate !== undefined
    && (!input.start || !Number.isFinite(input.annualRate) || input.annualRate < 0)) {
    return { ok: false, error: "请填写有效的年利率和计息起始日" };
  }
  const start = input.start || toDayIso(parsed.segments?.[0]?.start);
  const end = input.end || toDayIso(parsed.segments?.at(-1)?.end);
  const segments = parsed.segments ?? (input.annualRate === undefined ? null : [{
    annual_rate: input.annualRate, start, end,
  }]);
  if (segments && end && !calculateInterest({ principal: 0, rate_segments: segments, interest_start: start, interest_end: end }).ok) {
    return { ok: false, error: "请填写有效的年利率和计息日期。分段计息时，各段须连续并覆盖整个计息区间" };
  }
  return {
    ok: true,
    fields: {
      ...(segments && { rate_segments: segments }),
      interest_start: start ? `${start}T00:00:00.000Z` : null,
      interest_end: input.end ? `${input.end}T00:00:00.000Z` : null,
      interest_method: segments ? "simple" : null,
    },
  };
}
