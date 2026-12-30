import { roundCents } from "./claims-interest";

/** 旧案件沿用原人民币账面口径，界面语言与币种独立。 */
export function caseCurrency(value: unknown): string {
  return typeof value === "string" && /^[A-Z]{3}$/u.test(value) ? value : "CNY";
}

export const CLAIM_ATTACHMENT_LABELS = {
  contract: "合同协议",
  statement: "对账/申报明细",
  judgment: "裁判文书",
  invoice: "发票/回单",
  other: "其他材料",
} as const;

export type ClaimAttachmentType = keyof typeof CLAIM_ATTACHMENT_LABELS;
export const MAX_CLAIM_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function isClaimAttachmentType(value: unknown): value is ClaimAttachmentType {
  return typeof value === "string" && Object.hasOwn(CLAIM_ATTACHMENT_LABELS, value);
}

export const CLAIM_NATURE_LABELS = {
  ordinary: "普通债权",
  employee: "职工债权",
  secured: "有财产担保债权",
  construction_priority: "建设工程价款优先受偿权",
  tax: "税收债权",
  subordinated: "劣后债权",
  other: "其他",
} as const;

export type ClaimNature = keyof typeof CLAIM_NATURE_LABELS;

export type ClaimItem = {
  title: string;
  nature: ClaimNature;
  principal: number | null;
  fixed_interest: number | null;
  penalty: number | null;
  priority_claim: string | null;
  collateral_tag?: string;
  note: string | null;
  interest_start?: string | null;
  interest_end?: string | null;
  annual_rate?: number | null;
  rate_segments?: Record<string, unknown>[] | null;
};

export function formatClaimPrioritySummary(item: { collateral_tag?: string | null; priority_claim?: string | null }): string {
  const tag = item.collateral_tag?.trim();
  const claim = item.priority_claim?.trim();
  return [tag ? `担保物：${tag}` : "", claim].filter(Boolean).join("；") || "—";
}

export function isClaimNature(value: unknown): value is ClaimNature {
  return typeof value === "string" && Object.hasOwn(CLAIM_NATURE_LABELS, value);
}

export function summarizeClaimItems(items: readonly ClaimItem[]) {
  function sum(field: "principal" | "fixed_interest" | "penalty"): number | null {
    let total: number | null = null;
    for (const item of items) {
      const amount = item[field];
      if (amount !== null) total = (total ?? 0) + amount;
    }
    return total === null ? null : roundCents(total);
  }
  return { principal: sum("principal"), fixed_interest: sum("fixed_interest"), penalty: sum("penalty") };
}

export const CLAIM_PROGRESS_LABELS = {
  submitted: "已提交",
  accepted: "已受理",
  needs_info: "待补正",
  under_review: "审查中",
  decision_published: "已出结论",
  objected: "有异议",
  litigation_pending: "确权诉讼中",
  final: "已确认",
} as const;

export type ClaimProgressStage = keyof typeof CLAIM_PROGRESS_LABELS;

export const CLAIM_PROGRESS_EVENT_LABELS = { ...CLAIM_PROGRESS_LABELS, creditor_reply: "补正回复" } as const;

export const SUPPLEMENT_FEE_STATUS_LABELS = { unpaid: "未缴", waived: "免收", paid: "已缴" } as const;
export type SupplementFeeStatus = keyof typeof SUPPLEMENT_FEE_STATUS_LABELS;

export type ClaimPortalTokenStatus =
  | { ok: true; tokenStatus: "invalid" | "revoked" | "transferred" | "paused"; message: string }
  | {
      ok: true;
      tokenStatus: "active";
      /** Only present for an enabled, configured self-hosted claims portal. */
      privateTurnstileSiteKey?: string;
      caseName: string | null;
      currencyCode?: string;
      acceptanceDate: string | null;
      filingTimeZone?: string;
      effectiveFilingDeadline: string | null;
      isPastFilingDeadline: boolean;
      supplementFeeStandard: string | null;
    };

export type ClaimPortalSubmission = {
  paper?: { received: string; zone: string; review: boolean; additions?: PaperProgress[] };
  id: string | null;
  rosterId: string | null;
  identityCode: string | null;
  claimItems: ClaimItem[] | null;
  principal: number | null;
  fixedInterest: number | null;
  rateSegments: Record<string, unknown>[] | null;
  interestStart: string | null;
  interestEnd: string | null;
  interestMethod: string | null;
  penalty: number | null;
  statement: string | null;
  status: string | null;
  portalStage: ClaimProgressStage | null;
  isLateSupplement?: boolean;
  supplementFeeStatus?: SupplementFeeStatus | null;
  supplementFeeNote?: string | null;
  submittedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export function claimReceiptNo(submissionId?: string | null, masked = false): string | null {
  const id = submissionId?.replace(/^claim_submission:/u, "").replace(/[⟨⟩]/gu, "");
  return id ? `CLM-${masked ? "****" + id.slice(-4) : id}` : null;
}

export type ClaimPortalAttachment = {
  id: string | null;
  submissionId: string | null;
  attachmentType: ClaimAttachmentType | null;
  fileName: string | null;
  contentType: string | null;
  byteSize: number | null;
  uploadedAt: string | null;
  createdAt: string | null;
};

export type ClaimPortalSupplement = {
  id: string | null;
  submissionId: string | null;
  direction: string | null;
  body: string | null;
  actor: string | null;
  createdAt: string | null;
  dueAt: string | null;
  requestId: string | null;
  attachmentIds: string[];
};

export type ClaimItemDecision = {
  item_index: number;
  title: string;
  nature: ClaimNature;
  collateral_tag?: string;
  confirmed_principal: number;
  confirmed_interest: number;
  confirmed_penalty: number;
  unconfirmed_amount: number;
  voting_group?: string;
  waived_priority?: boolean;
};

export type PublishedClaimDecision = {
  version: number;
  confirmedPrincipal: number;
  confirmedInterest: number;
  confirmedPenalty: number;
  unconfirmedAmount: number;
  reason: string;
  publishedAt: string;
  itemDecisions?: ClaimItemDecision[];
};

export type PublicClaimsScheduleEntry = {
  submissionId: string;
  receiptNo: string;
  creditorName: string;
  identityHint: string | null;
  claimNatures: ClaimNature[];
  declaredTotal: number;
  confirmedTotal: number | null;
  unconfirmedTotal: number | null;
  stageLabel: string;
  stage?: ClaimProgressStage;
  isLateSupplement: boolean;
  supplementFeeStatus?: SupplementFeeStatus | null;
  collateralSummary?: string | null;
  isOwnSubmission: boolean;
};

export const EMPLOYEE_CLAIM_PUBLICITY_LABELS = {
  draft: "草稿",
  publicized: "已公示",
  objected: "有异议",
  confirmed: "已确认",
} as const;
export type EmployeeClaimPublicityStatus = keyof typeof EMPLOYEE_CLAIM_PUBLICITY_LABELS;

export type PublicEmployeeClaim = {
  id: string;
  employeeName: string;
  identityHint: string | null;
  wageAmount: number;
  compensationAmount: number;
  totalAmount: number;
  publicityStatus: Exclude<EmployeeClaimPublicityStatus, "draft">;
};

export type PublicClaimsSchedule = {
  entries: PublicClaimsScheduleEntry[];
  employeeClaims: {
    entries: PublicEmployeeClaim[];
    totalWage: number;
    totalCompensation: number;
    totalAmount: number;
  };
};

export const CLAIM_OBJECTION_STATUS_LABELS = {
  pending: "待复核",
  upheld: "维持原结论",
  adjusted: "已调整",
  litigation_pending: "确权诉讼中",
  withdrawn: "已撤回",
} as const;
export const OPEN_CLAIM_OBJECTION_STATUSES = ["pending", "litigation_pending"] as const;
export type ClaimObjectionStatus = keyof typeof CLAIM_OBJECTION_STATUS_LABELS;
export type ClaimObjectionKind = "self" | "cross_creditor";

export function claimObjectionReceiptNo(id: string): string {
  return `OBJ-${id.replace(/^claim_objection:/u, "").replace(/[⟨⟩]/gu, "")}`;
}

export type ClaimPortalObjection = {
  id: string;
  receiptNo?: string;
  targetSubmissionId: string;
  kind: ClaimObjectionKind;
  submittedByMe: boolean;
  grounds: string | null;
  requestedAmount: number | null;
  status: ClaimObjectionStatus;
  managerReply: string | null;
  lawsuitCaseNo: string | null;
  createdAt: string;
  repliedAt: string | null;
};

export type ClaimPortalTransferProvenance = {
  originalCreditorName: string;
  transfereeName: string;
  transferAmount: number;
  noticeDate: string;
  note: string | null;
};

export type CreditorPayoutAccount = {
  accountName: string;
  bankName: string;
  accountNumberHint: string;
  bankCode: string | null;
  confirmedAt: string;
};

export function claimIdentityHint(value: string | null | undefined): string | null {
  const code = value?.replace(/\s+/gu, "") ?? "";
  const suffix = code.length > 4 ? code.match(/[a-z\d]{4}$/iu)?.[0] : undefined;
  return suffix ? `尾号 ${suffix}` : null;
}

export function claimProgressStage(value: unknown): ClaimProgressStage | null {
  return typeof value === "string" && Object.hasOwn(CLAIM_PROGRESS_LABELS, value)
    ? value as ClaimProgressStage
    : null;
}

export function publicClaimStage(value: unknown, submissionStatus: unknown): ClaimProgressStage | null {
  const current = claimProgressStage(value);
  if (current) return current;
  if (submissionStatus === "closed") return "final";
  if (submissionStatus === "submitted" || submissionStatus === "needs_info") return submissionStatus;
  return null;
}

export function canAmendClaim(status: unknown, stage: unknown): boolean {
  return (status === "submitted" || status === "needs_info") && stage !== "final";
}

const beijingTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function formatClaimPortalTime(value: string | null | undefined): string {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? beijingTime.format(timestamp) : "—";
}

export type ClaimProgressEvent = {
  stage: keyof typeof CLAIM_PROGRESS_EVENT_LABELS;
  createdAt: string;
  actor: "本人" | "管理人";
};

export function claimCsvCell(value: unknown): string {
  if (value == null) return "";
  const text = String(value);
  const formulaPrefix = typeof value === "string"
    && (/^[\s\uFEFF]*[=+\-@＝＋－＠]/u.test(value) || /^[\r\n\t]/u.test(value));
  const safe = formulaPrefix ? `'${text}` : text;
  return /[",\n\r]/u.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export type PaperProgress = {
  version: number; received: string; at: string;
  status: "received" | "checking" | "requested" | "checked"; request?: string;
};
export type PaperAddition = {
  actor?: string;
  id: string; version: number; received: string; at: string; by: string;
  note: string; files: string[]; decision: number; previous?: number; reason?: string;
  review?: { actor?: string; decision: number; request: string; outcome: "return" | "retain" | "reconsider"; by: string; at: string; reason: string };
};
export type PaperCheckOutcome = "legacy" | "pending" | "verified" | "exception";
export type PaperCheck = {
  outcome: PaperCheckOutcome;
  canVerify?: boolean;
  canExcept?: boolean;
  reviewer?: string;
  reason?: string;
  at?: string;
};

export type PaperHistory = {
  enteredBy?: string;
  members?: { subject: string; label: string }[];
  check?: PaperCheck;
  submission: string; received: string; at: string; decision: number; stage: string;
  staged: { id: string; name: string }[]; items: PaperAddition[];
};
