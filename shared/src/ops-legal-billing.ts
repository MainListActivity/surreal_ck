export const PRIVACY_REQUEST_KINDS = ["access", "correction", "deletion", "export", "appeal"] as const;
export const PRIVACY_JURISDICTIONS = ["oregon", "eea-uk", "other", "unknown"] as const;
export const PRIVACY_DECISIONS = ["fulfilled", "denied", "referred"] as const;

export type PrivacyRequestView = {
  id: string;
  kind: (typeof PRIVACY_REQUEST_KINDS)[number];
  jurisdiction: (typeof PRIVACY_JURISDICTIONS)[number];
  originalRequestId: string | null;
  receivedAt: string;
  dueAt: string;
  respondedAt: string | null;
  decision: (typeof PRIVACY_DECISIONS)[number] | null;
  responseSummaryRef: string | null;
  exitIntake?: { subject: string; workspace: string | null; withdrawnAt: string | null; coolingDays: number | null };
  overdue: boolean;
};

export type OpsPage<T> = { items: T[]; nextOffset: number | null };

export type OpsTarget = { id: string; name: string; key: string };

export type HostedRetentionWindow = {
  endedAt: string;
  deleteAfter: string;
  daysUntilDelete: number;
};

export type HostedRetentionCandidate = OpsTarget & HostedRetentionWindow & { purgeStarted: boolean };
export type HostedRetentionPreview = {
  candidates: HostedRetentionCandidate[];
  missingExportHandoff: number;
};

export type HostedRetentionWorkspace = OpsTarget & {
  status: "active" | "archived";
  endedAt: string | null;
  deleteAfter: string | null;
  daysUntilDelete: number | null;
  exportHandoffRef: string | null;
  hold: boolean;
  purgeStarted: boolean;
  updatedAt: string;
};

export type PendingPaddleSubscription = {
  subscriptionId: string;
  purchaseKind?: "annual_transaction";
  customerId: string | null;
  planCode: string | null;
  seatQuantity: number | null;
  status: string;
  quotaState: "pending_claim" | "review_required";
  reviewReason?: PaddleLiveReviewReason;
};

export type PaddleLiveReviewReason = "plan_mismatch" | "currency_mismatch" | "amount_mismatch" | "payment_mismatch" | "account_limit" | "product_mapping_missing" | "duplicate_active_subscription";

export type PaddleClaimOutcome = "claimed" | "blocked_by_assignment" | "review_required";
