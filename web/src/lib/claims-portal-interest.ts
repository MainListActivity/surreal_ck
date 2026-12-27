// Public filing receives JSON and form values, not database SDK objects.
// Keep these pure validators out of the administrator's direct-connection module.
import { calculateInterest } from "@surreal-ck/shared/claims-interest";

export function claimInputDayIso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) return null;
    const day = new Date(ms).toISOString().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/u.test(value) && day !== value ? null : day;
  }
  return null;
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
export function hasCompleteClaimRateSegment(segment: Record<string, unknown>, dayIso = claimInputDayIso): segment is Record<string, unknown> & { annual_rate: number } {
  return typeof segment.annual_rate === "number" && Number.isFinite(segment.annual_rate)
    && dayIso(segment.start) !== null && dayIso(segment.end) !== null;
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
  const start = input.start || claimInputDayIso(parsed.segments?.[0]?.start);
  const end = input.end || claimInputDayIso(parsed.segments?.at(-1)?.end);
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
