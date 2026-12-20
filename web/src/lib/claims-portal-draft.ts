import { isClaimNature, type ClaimItem } from "@surreal-ck/shared/claims-portal";
import { loadDrafts, removeDraft, saveDraft } from "./session-draft";

export const CLAIMS_PORTAL_DRAFT_KEY = "claims-portal-filing";

export type ClaimsPortalDraftPayload = {
  claimItems: ClaimItem[];
  interestStart: string;
  interestEnd: string;
  statement: string;
  rateAnnual?: number;
  rateSegmentsJson: string;
  lateSupplementAcknowledged: boolean;
  editing: boolean;
  supplementReply: string;
  requestId: string;
  submissionId: string | null;
  savedAt: string;
};

export type ClaimsPortalFormSnapshotInput = {
  claimItems: ClaimItem[];
  interestStart: string;
  interestEnd: string;
  statement: string;
  rateAnnual?: number;
  rateSegmentsJson: string;
  lateSupplementAcknowledged: boolean;
  supplementReply: string;
};

/**
 * 为每个 `(slug, linkToken)` 生成独立的 session-draft 命名空间。
 * 使用 SHA-256 摘要避免在 sessionStorage 键中写入明文链接令牌。
 */
export async function claimsPortalDraftNamespace(slug: string, linkToken: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(["claims-portal-draft-v1", slug, linkToken]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const encodedSlug = encodeURIComponent(slug).replace(/\./g, "%2E");
  return `ckdraft.v1.claims-portal%3A${hash}.${encodedSlug}`;
}

export function claimsPortalFormSnapshot(input: ClaimsPortalFormSnapshotInput): string {
  return JSON.stringify({
    claimItems: input.claimItems,
    interestStart: input.interestStart,
    interestEnd: input.interestEnd,
    statement: input.statement,
    rateAnnual: input.rateAnnual ?? null,
    rateSegmentsJson: input.rateSegmentsJson,
    lateSupplementAcknowledged: input.lateSupplementAcknowledged,
    supplementReply: input.supplementReply,
  });
}

function isValidClaimItem(raw: unknown): raw is ClaimItem {
  if (!raw || typeof raw !== "object") return false;
  const item = raw as Partial<ClaimItem>;
  return (
    typeof item.title === "string"
    && isClaimNature(item.nature)
    && (item.principal === undefined || item.principal === null || typeof item.principal === "number")
    && (item.fixed_interest === undefined || item.fixed_interest === null || typeof item.fixed_interest === "number")
    && (item.penalty === undefined || item.penalty === null || typeof item.penalty === "number")
    && (item.priority_claim === undefined || item.priority_claim === null || typeof item.priority_claim === "string")
    && (item.collateral_tag === undefined || typeof item.collateral_tag === "string")
    && (item.note === undefined || item.note === null || typeof item.note === "string")
  );
}

export function parseClaimsPortalDraft(raw: unknown): ClaimsPortalDraftPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const draft = raw as Partial<ClaimsPortalDraftPayload>;
  if (
    !Array.isArray(draft.claimItems)
    || draft.claimItems.length === 0
    || !draft.claimItems.every(isValidClaimItem)
    || typeof draft.interestStart !== "string"
    || typeof draft.interestEnd !== "string"
    || typeof draft.statement !== "string"
    || (draft.rateAnnual !== undefined && typeof draft.rateAnnual !== "number")
    || typeof draft.rateSegmentsJson !== "string"
    || typeof draft.lateSupplementAcknowledged !== "boolean"
    || typeof draft.editing !== "boolean"
    || typeof draft.supplementReply !== "string"
    || typeof draft.requestId !== "string"
    || (draft.submissionId !== null && typeof draft.submissionId !== "string")
    || typeof draft.savedAt !== "string"
  ) {
    return null;
  }
  return {
    claimItems: draft.claimItems,
    interestStart: draft.interestStart,
    interestEnd: draft.interestEnd,
    statement: draft.statement,
    rateAnnual: draft.rateAnnual,
    rateSegmentsJson: draft.rateSegmentsJson,
    lateSupplementAcknowledged: draft.lateSupplementAcknowledged,
    editing: draft.editing,
    supplementReply: draft.supplementReply,
    requestId: draft.requestId,
    submissionId: draft.submissionId,
    savedAt: draft.savedAt,
  };
}

/** 只持久化申报表单草稿字段；pagePath 不含链接令牌，且绝不存入身份凭证或人机验证票据。 */
export function saveClaimsPortalDraft(namespace: string, slug: string, payload: ClaimsPortalDraftPayload): void {
  saveDraft(
    {
      kind: "form-field",
      key: CLAIMS_PORTAL_DRAFT_KEY,
      label: "claims-portal",
      value: payload,
      pagePath: `/claims/${encodeURIComponent(slug)}`,
    },
    namespace,
  );
}

export function loadClaimsPortalDraft(namespace: string): ClaimsPortalDraftPayload | null {
  const entry = loadDrafts("form-field", namespace).find((item) => item.key === CLAIMS_PORTAL_DRAFT_KEY);
  return entry ? parseClaimsPortalDraft(entry.value) : null;
}

export function clearClaimsPortalDraft(namespace: string): void {
  removeDraft("form-field", CLAIMS_PORTAL_DRAFT_KEY, namespace);
}

export function isUploadRestartError(error: { status?: number; code?: string } | null | undefined): boolean {
  if (!error) return false;
  return (
    error.status === 502
    || error.status === 503
    || error.status === 504
    || error.code === "hono-origin-unreachable"
  );
}
