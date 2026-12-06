import { z } from "zod";
import type { ClaimNature } from "./claims-portal";

export const OBSERVER_ROLES = ["committee", "court"] as const;
export type ObserverRole = typeof OBSERVER_ROLES[number];

export const OBSERVER_STAGES = [
  "submitted", "accepted", "needs_info", "under_review", "decision_published", "final", "other",
] as const;
export const OBSERVER_CLAIM_TYPES = [
  "ordinary", "employee", "secured", "construction_priority", "tax", "subordinated", "mixed", "other",
] as const satisfies readonly (ClaimNature | "mixed")[];
export const OBSERVER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const OBSERVER_TOKEN_ID_PATTERN = /^[0-9a-f]{32}$/u;
export const OBSERVER_ACCESS_LOCKED = "observer-access-locked";
export const OBSERVER_TIME_ZONE = "Asia/Shanghai";
export const OBSERVER_METRIC_VERSION = "observer/v1";

const count = z.number().int().nonnegative();
const groupedCount = count.min(3);

// 公开白名单同时约束嵌套分组的键。Zod 去掉未声明的字段。
export const observerCommonSnapshot = z.object({
  generated_at: z.iso.datetime().nullable(),
  metric_version: z.literal(OBSERVER_METRIC_VERSION).nullable(),
  submitted_count: groupedCount.nullable(),
  reviewed_count: groupedCount.nullable(),
  stage_counts: z.array(z.object({ group: z.enum(OBSERVER_STAGES), count: groupedCount })).nullable(),
  declared_total: z.number().nonnegative().nullable(),
  confirmed_total: z.number().nonnegative().nullable(),
  claim_type_distribution: z.array(z.object({ group: z.enum(OBSERVER_CLAIM_TYPES), count: groupedCount })).nullable(),
  weekly_progress: z.array(z.object({
    week_start: z.union([z.iso.date(), z.literal("other")]), count: groupedCount,
  })).nullable(),
});

export const observerCourtSnapshot = observerCommonSnapshot.extend({
  // 06 的截止口径经律师确认后，在此接入通过发布保护的异议指标。
  open_objection_count: z.null(),
  oldest_objection_wait_days_band: z.null(),
});

export type ObserverCommonSnapshot = z.infer<typeof observerCommonSnapshot>;
export type ObserverSnapshot = ObserverCommonSnapshot | z.infer<typeof observerCourtSnapshot>;

export type ObserverIssuedLink = { token: string; access_code: string };
export type ObserverSession = { session: string; expires_at: number };
export type ObserverPublishResult = { status: "published" | "unchanged" | "held" };

export function observerPortalPath(slug: string, token: string): string {
  return `/observer/${encodeURIComponent(slug)}#${encodeURIComponent(token)}`;
}
