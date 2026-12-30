<script lang="ts">
  import { paperTime } from "../lib/paper-time";
  import PaperAdditions from "./PaperAdditions.svelte";
  import { writeIssueText, type WriteIssue } from "../lib/write-issue";
  import { caseMoney } from "../lib/i18n/case-money";
  import { claimLabels, localizedClaimIdentityHint } from "../lib/i18n/claim-labels";
  import { claimsInterestErrorsEn } from "../lib/i18n/claims-interest-errors.en";
  import { localeTag } from "../lib/i18n/locale";
  import { claimsReviewCatalog } from "../lib/i18n/claims-review";
  import { modalDialog } from "../lib/modal-dialog";
  import { Calculator, Download, FileSpreadsheet, GitCompareArrows, RefreshCw, Send, X } from "@lucide/svelte";
  import { untrack } from "svelte";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import { DateTime } from "surrealdb";
  import { roundCents } from "@surreal-ck/shared/claims-interest";
  import {
    type SupplementFeeStatus,
    formatClaimPrioritySummary,
    type ClaimItemDecision,
  } from "@surreal-ck/shared/claims-portal";
  import { authFetch, OidcExpiredError } from "../lib/api";
  import { recalculateSubmission, recalculateSubmissionItems, type ItemInterestOverride, type RecalculateItemsResult } from "../lib/claims-interest";
  import { MultidimWriteOutcomeError, syncClaimsToMultidimSheets } from "../lib/claims-multidim-sync";
  import DistributionExecutionPanel from "./DistributionExecutionPanel.svelte";
  import {
    advanceClaimProgress,
    advanceClaimProgressBatch,
    buildClaimCorrespondenceCsv,
    buildReconciliationCsv,
    buildUndisputedClaimsCsv,
    canConfirmClaim,
    loadReconciliation,
    loadSupplementTemplates,
    openClaimObjectionTargets,
    publishClaimDecision,
    sameRecordActor,
    submitClaimDecisionDraft,
    reviewClaimDecisionDraft,
    saveSupplementFee,
    registerClaimTransfer,
    bindTransferredCreditor,
    registerClaimsConfirmation,
    reviewClaimObjection,
    saveFinding,
    saveSupplementTemplate,
    sendSupplementRequest,
    type ClaimFollowUpState,
    type ClaimDecisionDraft,
    type PendingClaimDecision,
    type ClaimTransferRecord,
    type ClaimSupplement,
    type ReconAttachment,
    type ReconCategory,
    type ReconFinding,
    type ReconObjection,
    type ReconRow,
    type SupplementTemplate,
  } from "../lib/claims-reconcile";
  import { downloadFile } from "../lib/download-file";
  import { loadCurrentUser } from "../lib/profile-data";
  import { loadWorkspaceQuota } from "../lib/quota/client";
  import { getSurreal } from "../lib/surreal";
  import { downloadCsvFile } from "../lib/workbook-csv-export";

  const reviewCopy = $derived($claimsReviewCatalog.messages);
  const language = $derived($claimsReviewCatalog.language);
  const labels = $derived(claimLabels[language]);
  let currencyCode = $state<string>();
  const money = $derived(caseMoney(language, currencyCode));

  let { slug, onclose, layout = "modal", openCourtBatch = false, onupdated }: {
    slug?: string;
    onclose?: () => void;
    layout?: "modal" | "page";
    openCourtBatch?: boolean;
    onupdated?: () => void;
  } = $props();

  let busy = $state(false);
  let error = $state<string | null>(null);
  let loadedForDb = $state("");
  let reconciliationReadFailed = $state(false);
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  const reconciliationReady = $derived(workspaceDb !== "" && loadedForDb === workspaceDb);
  let rows = $state<ReconRow[]>([]);
  let findings = $state<ReconFinding[]>([]);
  let supplements = $state<ClaimSupplement[]>([]);
  let objections = $state<ReconObjection[]>([]);
  let selected = $state<ReconRow | null>(null);
  let actorName = $state(claimLabels.zh.roles.administrator);
  let isAdmin = $state(false);
  let currentUserId = $state("");
  let requirePartnerApproval = $state(false);
  let decisionDrafts = $state<PendingClaimDecision[]>([]);
  let transfers = $state<ClaimTransferRecord[]>([]);
  let reviewComment = $state("");
  let feeStatus = $state<SupplementFeeStatus>("unpaid");
  let feeNote = $state("");
  let transferForm = $state<{ name: string; subjectType: "enterprise" | "person"; identityCode: string; amount?: number; noticeDate: string; note: string } | null>(null);
  let bindingCode = $state("");
  let filter = $state<"all" | ReconCategory>("all");
  let followUpFilter = $state<"all" | ClaimFollowUpState>("all");
  let followUp = $state<Awaited<ReturnType<typeof loadReconciliation>>["followUp"]>(new Map());
  let recalcBusy = $state(false);
  let itemOverrides = $state<ItemInterestOverride[]>([]);
  let itemRecalculation = $state<Extract<RecalculateItemsResult, { ok: true }> | null>(null);
  let actionBusy = $state(false);
  let syncBusy = $state(false);
  let syncUnconfirmedIssue = $state<WriteIssue | null>(null);
  const syncUnconfirmed = $derived(syncUnconfirmedIssue !== null);
  let syncNotice = $state<string | null>(null);
  let distOpen = $state(false);
  let downloadingId = $state<string | null>(null);
  let downloadError = $state("");

  // 结论表单
  let findingState = $state<"open" | "waiting_creditor" | "resolved">("open");
  let findingNote = $state("");
  // 补充要求表单
  let supplementBody = $state("");
  let supplementDueAt = $state("");
  let supplementTemplates = $state<SupplementTemplate[]>([]);
  let supplementTemplateKey = $state("");
  let confirmedPrincipal = $state<number | undefined>();
  let confirmedInterest = $state<number | undefined>();
  let confirmedPenalty = $state<number | undefined>();
  let unconfirmedAmount = $state<number | undefined>();
  let decisionReason = $state("");
  let temporaryVotingWeight = $state<number>();
  let temporaryVotingNote = $state("");
  const itemAmountFields = $derived([
    ["confirmed_principal", reviewCopy.confirmedPrincipal],
    ["confirmed_interest", reviewCopy.confirmedInterest],
    ["confirmed_penalty", reviewCopy.confirmedPenalty],
    ["unconfirmed_amount", reviewCopy.rejectedAmount],
  ] as const);
  type ItemAmountField = typeof itemAmountFields[number][0];
  type ItemDecisionForm = Omit<ClaimItemDecision, ItemAmountField> & Partial<Pick<ClaimItemDecision, ItemAmountField>>;
  let useItemDecisions = $state(false);
  let decisionsByItem = $state<ItemDecisionForm[]>([]);
  let reviewId = $state("");
  let reviewStatus = $state<"upheld" | "adjusted" | "litigation_pending" | "withdrawn">("upheld");
  let managerReply = $state("");
  let lawsuitCaseNo = $state("");
  let checkedIds = $state<string[]>([]);
  let rulingNumber = $state("");
  let ruledAt = $state("");
  let rulingSummary = $state("");
  let actionNotice = $state("");
  const openObjectionTargets = $derived(openClaimObjectionTargets(objections));
  const disputed = $derived(objections.filter((row) => idStr(row.target_submission_id) === selected?.submission_id));
  const checkedRows = $derived(rows.filter((row) => row.submission_id && checkedIds.includes(row.submission_id)));
  const courtCandidates = $derived(rows.filter((row) => canConfirmClaim(row, openObjectionTargets)));
  const checkedForCourt = $derived(checkedRows.length > 0 && checkedRows.every((row) => canConfirmClaim(row, openObjectionTargets)));
  const selectedDraft = $derived(decisionDrafts.find((draft) => idStr(draft.submission_id) === selected?.submission_id
    && draft.version === (selected?.latest_decision?.version ?? 0) + 1));
  const draftingLocked = $derived(requirePartnerApproval && selectedDraft?.status === "pending_approval" && !sameRecordActor(selectedDraft.drafted_by, currentUserId));
  const selectedTransfers = $derived(transfers.filter((record) => idStr(record.roster_id) === selected?.roster_id));
  const canDraft = $derived((requirePartnerApproval ? !!currentUserId : isAdmin) && selected?.portal_stage != null &&
    ["under_review", "decision_published", "objected", "litigation_pending"].includes(selected.portal_stage));
  const canPublish = $derived(canDraft && isAdmin && !requirePartnerApproval);
  const canFillItemInterest = $derived(canDraft && !draftingLocked && itemRecalculation !== null
    && idStr(selected?.calculation?.id) === itemRecalculation.calculation_id
    && selected?.claim_items.length === decisionsByItem.length);
  const nextStage = $derived(
    selected?.portal_stage === "submitted" ? "accepted"
      : selected?.portal_stage === "accepted" || selected?.portal_stage === "needs_info" ? "under_review" : null,
  );
  const canRequestSupplement = $derived(selected?.portal_stage != null &&
    ["submitted", "accepted", "needs_info", "under_review"].includes(selected.portal_stage));
  const selectedTemplate = $derived(supplementTemplates.find((entry) => entry.key === supplementTemplateKey));
  function quotaViewProvider() {
    if (!slug) return undefined;
    return () => loadWorkspaceQuota(slug).catch(() => null);
  }

  async function syncToMultidim() {
    if (!isAdmin || syncBusy || syncUnconfirmed || busy || rows.length === 0) return;
    syncBusy = true;
    syncNotice = null;
    error = null;
    try {
      const res = await syncClaimsToMultidimSheets(
        getSurreal(),
        { rows, findings },
        { getWorkspaceQuotaView: quotaViewProvider() },
      );
      syncNotice = reviewCopy.syncResult(res.syncedCreditors, res.creditorsSheetLabel, res.syncedClaims, res.claimsSheetLabel);
    } catch (cause) {
      if (cause instanceof MultidimWriteOutcomeError) {
        if (cause.issue.code === "unconfirmed") syncUnconfirmedIssue = cause.issue;
        else error = writeIssueText(cause.issue, language);
      } else error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      syncBusy = false;
    }
  }

  function fmtAmount(value: number | null | undefined): string {
    return typeof value === "number" && Number.isFinite(value) ? money.format(value) : "—";
  }

  function fmtFileSize(bytes: number | null): string {
    if (bytes === null) return reviewCopy.unknownSize;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }

  async function downloadAttachment(attachment: ReconAttachment) {
    if (downloadingId) return;
    downloadError = "";
    if (!slug) {
      downloadError = reviewCopy.workspaceMissing;
      return;
    }
    downloadingId = attachment.id;
    try {
      const response = await authFetch(
        `/api/workspaces/${encodeURIComponent(slug)}/claims-portal/attachments/${encodeURIComponent(attachment.id)}/download`,
        { cache: "no-store", credentials: "omit" },
      );
      if (response.ok) {
        downloadFile(await response.blob(), attachment.file_name ?? reviewCopy.claimAttachment);
      } else {
        const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
        const message = body?.error?.message;
        downloadError = message && /\p{Script=Han}/u.test(message) ? message : reviewCopy.attachmentDownloadFailed;
      }
    } catch (cause) {
      downloadError = cause instanceof OidcExpiredError ? reviewCopy.loginExpired : reviewCopy.attachmentDownloadFailed;
    } finally {
      downloadingId = null;
    }
  }

  function fmtTime(value: unknown): string {
    if (value instanceof DateTime) return value.toDate().toISOString().replace("T", " ").slice(0, 19);
    if (typeof value === "string") return value.replace("T", " ").slice(0, 19);
    return "—";
  }

  function segText(seg: Record<string, unknown>, key: "start" | "end" | "days" | "base" | "annual_rate" | "interest"): string {
    const value = seg[key];
    if (key === "annual_rate" && typeof value === "number") return (value * 100).toFixed(4) + "%";
    if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2);
    return typeof value === "string" ? value : "—";
  }

  function idStr(value: unknown): string {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "toString" in value) return String(value);
    return "";
  }

  function findingFor(row: ReconRow): ReconFinding | undefined {
    return findings.find((f) => f.identity_code === row.identity_code);
  }

  function supplementsFor(row: ReconRow): ClaimSupplement[] {
    if (!row.submission_id) return [];
    return supplements.filter((s) => idStr(s.submission_id) === row.submission_id);
  }

  const filteredRows = $derived(
    rows.filter((row) =>
      (filter === "all" || row.categories.includes(filter))
      && (followUpFilter === "all" || followUp.get(row.roster_id ?? "")?.states.includes(followUpFilter)),
    ),
  );

  const categoryCounts = $derived.by(() => {
    const counts = { amount_mismatch: 0, interest_mismatch: 0, missing_evidence: 0, identity_mismatch: 0 };
    for (const row of rows) {
      for (const c of row.categories) counts[c] += 1;
    }
    return counts;
  });

  function selectRow(row: ReconRow) {
    selected = row;
    itemOverrides = row.claim_items.map(() => ({}));
    itemRecalculation = null;
    downloadError = "";
    supplementBody = "";
    supplementDueAt = "";
    supplementTemplateKey = "";
    reviewId = "";
    reviewComment = "";
    feeStatus = row.supplement_fee_status ?? "unpaid";
    feeNote = row.supplement_fee_note ?? "";
    transferForm = null;
    bindingCode = "";
    resetDecision(row);
    const finding = findingFor(row);
    findingState = (finding?.state as typeof findingState) ?? "open";
    findingNote = typeof finding?.manager_note === "string" ? finding.manager_note : "";
  }

  function resetDecision(row: ReconRow | null) {
    const draft = decisionDrafts.find((entry) => idStr(entry.submission_id) === row?.submission_id
      && entry.version === (row?.latest_decision?.version ?? 0) + 1);
    const decision = (requirePartnerApproval ? draft : undefined) ?? row?.latest_decision;
    confirmedPrincipal = decision?.confirmed_principal;
    confirmedInterest = decision?.confirmed_interest;
    confirmedPenalty = decision?.confirmed_penalty;
    unconfirmedAmount = decision?.unconfirmed_amount;
    decisionReason = decision?.reason ?? reviewCopy.defaultDecisionReason;
    temporaryVotingWeight = decision?.temporary_voting_weight;
    temporaryVotingNote = decision?.temporary_voting_note ?? "";
    useItemDecisions = Boolean(decision?.item_decisions?.length);
    const previous = new Map(decision?.item_decisions?.map((item) => [item.item_index, item]));
    decisionsByItem = (row?.claim_items ?? []).map((item, index) => {
      const saved = previous.get(index);
      return saved ? { ...saved }
        : { item_index: index, title: item.title ?? `${reviewCopy.ordinal}${index + 1}${reviewCopy.claimSuffix}`, nature: item.nature ?? "other", collateral_tag: item.collateral_tag };
    });
  }

  function decisionDraft(): ClaimDecisionDraft {
    let itemDecisions: ClaimItemDecision[] | undefined;
    if (useItemDecisions) {
      itemDecisions = decisionsByItem.map((item) => {
        const { confirmed_principal, confirmed_interest, confirmed_penalty, unconfirmed_amount } = item;
        if (confirmed_principal === undefined || confirmed_interest === undefined
          || confirmed_penalty === undefined || unconfirmed_amount === undefined) {
          throw new Error(reviewCopy.itemAmountsRequired);
        }
        return { ...item, confirmed_principal, confirmed_interest, confirmed_penalty, unconfirmed_amount };
      });
    }
    return {
      confirmedPrincipal, confirmedInterest, confirmedPenalty, unconfirmedAmount, reason: decisionReason,
      itemDecisions, temporaryVotingWeight, temporaryVotingNote,
    };
  }

  function actionError(cause: unknown, fallback: string): string {
    if (!(cause instanceof Error)) return fallback;
    if (cause.message.includes("unresolved objections")) return reviewCopy.openDispute;
    if (cause.message.includes("court ruling: only published")) return reviewCopy.stageChanged;
    if (cause.message.includes("claim decision: version changed")) return reviewCopy.newDecision;
    if (cause.message.includes("partner approval required")) return reviewCopy.secondaryReviewRequired;
    if (cause.message.includes("separate approver required")) return reviewCopy.separateReviewer;
    if (cause.message.includes("claim draft: submission changed")) return reviewCopy.submissionChanged;
    if (cause.message.includes("claim draft: invalid")) return reviewCopy.draftChanged;
    if (cause.message.includes("claim objection: revised decision required")) return reviewCopy.objectionAdjustmentRequired;
    if (cause.message.includes("claim transfer: full")) return reviewCopy.completeTransferRequired;
    if (cause.message.includes("claim transfer: roster changed")) return reviewCopy.identityChanged;
    if (cause.message.includes("creditor_roster_identity_code_unique")) return reviewCopy.identityInUse;
    if (cause.message.includes("claim decision: item coverage mismatch")) return reviewCopy.itemSetChanged;
    if (cause.message.includes("claim objection: invalid review")) return reviewCopy.objectionStageMismatch;
    return language === "zh" && /^(请|异议已更新|审查结论已有|部分申报状态已变更|未能)/u.test(cause.message) ? cause.message : fallback;
  }

  async function publishDecision() {
    if (!selected?.submission_id || !canDraft || actionBusy || (requirePartnerApproval && draftingLocked)) return;
    actionBusy = true;
    error = null;
    try {
      if (requirePartnerApproval) {
        await submitClaimDecisionDraft(getSurreal(), selected.submission_id, decisionDraft(), currentUserId);
        actionNotice = reviewCopy.draftSubmitted;
      } else {
        await publishClaimDecision(getSurreal(), selected.submission_id, decisionDraft());
      }
      await reload();
      resetDecision(selected);
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, reviewCopy.decisionSaveFailed);
    } finally {
      actionBusy = false;
    }
  }

  async function reviewDraft(status: "approved" | "returned") {
    if (!isAdmin || !selectedDraft || actionBusy) return;
    actionBusy = true;
    error = null;
    try {
      await reviewClaimDecisionDraft(getSurreal(), selectedDraft, status, reviewComment);
      actionNotice = status === "approved" ? reviewCopy.decisionPublished : reviewCopy.draftReturned;
      reviewComment = "";
      await reload();
      resetDecision(selected);
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, reviewCopy.reviewFailed);
    } finally {
      actionBusy = false;
    }
  }

  async function updateFee() {
    if (!isAdmin || !selected?.submission_id || actionBusy) return;
    actionBusy = true;
    error = null;
    try {
      await saveSupplementFee(getSurreal(), selected.submission_id, feeStatus, feeNote);
      actionNotice = reviewCopy.feeSaved;
      await reload();
    } catch (cause) {
      error = actionError(cause, reviewCopy.feeSaveFailed);
    } finally {
      actionBusy = false;
    }
  }

  async function submitTransfer(event: SubmitEvent) {
    event.preventDefault();
    if (!isAdmin || !selected?.roster_id || actionBusy) return;
    actionBusy = true;
    error = null;
    try {
      if (transferForm) {
        await registerClaimTransfer(getSurreal(), selected, { ...transferForm, amount: transferForm.amount });
        transferForm = null;
        actionNotice = reviewCopy.transferRecorded;
      } else {
        await bindTransferredCreditor(getSurreal(), selected.roster_id, bindingCode);
        bindingCode = "";
        actionNotice = reviewCopy.assigneeLinked;
      }
      await reload();
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, reviewCopy.transferFailed);
    } finally {
      actionBusy = false;
    }
  }

  async function reload(preserveDecision = false) {
    const targetDb = workspaceDb;
    busy = true;
    error = null;
    try {
      const db = getSurreal();
      const data = await loadReconciliation(db);
      if (workspaceDb === targetDb) loadedForDb = targetDb;
      rows = data.rows;
      currencyCode = data.currencyCode;
      findings = data.findings;
      supplements = data.supplements;
      objections = data.objections;
      followUp = data.followUp;
      decisionDrafts = data.decisionDrafts;
      transfers = data.transfers;
      requirePartnerApproval = data.requirePartnerApproval;
      if (selected) {
        const { roster_id, identity_code, claim_items } = selected;
        selected = rows.find((row) => roster_id ? row.roster_id === roster_id : row.identity_code === identity_code) ?? null;
        const itemsChanged = JSON.stringify(selected?.claim_items) !== JSON.stringify(claim_items);
        if (itemsChanged) {
          itemOverrides = selected?.claim_items.map(() => ({})) ?? [];
          itemRecalculation = null;
        }
        if (itemsChanged || (requirePartnerApproval && !preserveDecision)) resetDecision(selected);
      }
      reconciliationReadFailed = false;
    } catch (cause) {
      reconciliationReadFailed = true;
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      busy = false;
    }
  }

  function startReview(objection: ReconObjection) {
    reviewId = idStr(objection.id);
    reviewStatus = objection.status === "upheld" || objection.status === "adjusted" ? "litigation_pending" : "upheld";
    managerReply = objection.manager_reply ?? "";
    lawsuitCaseNo = objection.lawsuit_case_no ?? "";
  }

  async function reviewObjection(objection: ReconObjection) {
    if (actionBusy || !isAdmin) return;
    actionBusy = true;
    error = null;
    try {
      await reviewClaimObjection(getSurreal(), objection, {
        status: reviewStatus, reply: managerReply, lawsuitCaseNo,
        decision: reviewStatus === "adjusted" && canPublish ? decisionDraft() : undefined,
      });
      reviewId = "";
      await reload();
      resetDecision(selected);
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, reviewCopy.objectionReviewFailed);
    } finally {
      actionBusy = false;
    }
  }

  async function batchProgress(stage: "accepted" | "under_review") {
    if (actionBusy || !isAdmin) return;
    actionBusy = true;
    error = null;
    actionNotice = "";
    try {
      await advanceClaimProgressBatch(getSurreal(), { submissionIds: checkedIds, stage, actor: actorName });
      actionNotice = reviewCopy.advanced(checkedIds.length, labels.progress[stage]);
      await reload();
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, reviewCopy.advanceFailed);
    } finally {
      actionBusy = false;
    }
  }

  function downloadUndisputedClaims() {
    if (!checkedForCourt) return;
    downloadCsvFile({ content: buildUndisputedClaimsCsv(checkedRows), fileName: reviewCopy.uncontestedFilename });
  }

  async function confirmCourtBatch(event: SubmitEvent) {
    event.preventDefault();
    if (!isAdmin || actionBusy || !checkedForCourt) return;
    actionBusy = true;
    error = null;
    actionNotice = "";
    try {
      await registerClaimsConfirmation(getSurreal(), { ruling_number: rulingNumber, ruled_at: ruledAt, summary: rulingSummary }, checkedRows);
      actionNotice = `${reviewCopy.confirmedOrderPrefix}${checkedRows.length}${reviewCopy.claimSuffix}`;
      checkedIds = [];
      rulingNumber = "";
      ruledAt = "";
      rulingSummary = "";
      await reload();
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, reviewCopy.confirmOrderFailed);
    } finally {
      actionBusy = false;
    }
  }

  async function recalcSelected() {
    if (!selected?.submission_id || recalcBusy) return;
    recalcBusy = true;
    error = null;
    try {
      const res = await recalculateSubmission(getSurreal(), selected.submission_id);
      if (!res.ok) {
        const detail = language === "en" ? claimsInterestErrorsEn[res.error.code] : `${res.error.code} · ${res.error.message}`;
        error = reviewCopy.recalculationError + detail;
      } else {
        itemRecalculation = null;
        await reload();
      }
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      recalcBusy = false;
    }
  }

  async function recalcItemsSelected() {
    const submissionId = selected?.submission_id;
    if (!submissionId || recalcBusy || actionBusy || busy) return;
    recalcBusy = true;
    error = null;
    itemRecalculation = null;
    try {
      const result = await recalculateSubmissionItems(getSurreal(), submissionId,
        itemOverrides.map(({ start, end, annualRate }) => ({ start: start || undefined, end: end || undefined, annualRate })));
      if (!result.ok) {
        if (selected?.submission_id === submissionId) {
          const detail = language === "en" ? claimsInterestErrorsEn[result.error.code] : result.error.message;
          error = reviewCopy.itemRecalculationError + detail;
        }
        return;
      }
      await reload(true);
      if (selected?.submission_id === submissionId && idStr(selected.calculation?.id) === result.calculation_id) {
        itemRecalculation = result;
      }
    } catch (cause) {
      if (selected?.submission_id === submissionId) error = actionError(cause, reviewCopy.itemSnapshotFailed);
    } finally {
      recalcBusy = false;
    }
  }

  function fillItemInterest() {
    if (!canFillItemInterest || !itemRecalculation || !selected || busy || actionBusy || recalcBusy) return;
    const interestByIndex = new Map(itemRecalculation.items.map((item) => [item.item_index, item.total_interest]));
    for (const item of decisionsByItem) {
      item.confirmed_principal ??= selected.claim_items[item.item_index]?.principal ?? 0;
      item.confirmed_interest = interestByIndex.get(item.item_index) ?? item.confirmed_interest;
    }
    useItemDecisions = true;
    confirmedPrincipal = roundCents(decisionsByItem.reduce((sum, item) => sum + (item.confirmed_principal ?? 0), 0));
    confirmedInterest = roundCents(decisionsByItem.reduce((sum, item) => sum + (item.confirmed_interest ?? 0), 0));
    actionNotice = reviewCopy.interestCopied;
  }

  async function saveConclusion() {
    if (!selected || actionBusy) return;
    actionBusy = true;
    error = null;
    try {
      await saveFinding(getSurreal(), {
        identity_code: selected.identity_code,
        categories: selected.categories,
        manager_note: findingNote.trim() === "" ? null : findingNote.trim(),
        state: findingState,
        linked_submission_id: selected.submission_id,
        updated_by: actorName,
      });
      await reload();
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      actionBusy = false;
    }
  }

  async function sendRequest() {
    if (!selected?.submission_id || actionBusy || !canRequestSupplement) return;
    actionBusy = true;
    error = null;
    try {
      await sendSupplementRequest(getSurreal(), {
        submission_id: selected.submission_id,
        body: supplementBody,
        actor: actorName,
        dueAt: supplementDueAt ? new Date(supplementDueAt).toISOString() : undefined,
        templateKey: supplementTemplateKey || undefined,
      });
      supplementBody = "";
      supplementDueAt = "";
      supplementTemplateKey = "";
      await reload();
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      actionBusy = false;
    }
  }

  async function saveTemplate() {
    if (!selectedTemplate || actionBusy || !isAdmin) return;
    actionBusy = true;
    error = null;
    try {
      const db = getSurreal();
      await saveSupplementTemplate(db, { ...selectedTemplate, body: supplementBody });
      supplementTemplates = await loadSupplementTemplates(db);
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      actionBusy = false;
    }
  }

  async function updateProgress() {
    if (!selected?.submission_id || !nextStage || actionBusy) return;
    actionBusy = true;
    error = null;
    try {
      await advanceClaimProgress(getSurreal(), {
        submissionId: selected.submission_id,
        stage: nextStage,
        actor: actorName,
      });
      await reload();
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      actionBusy = false;
    }
  }

  function exportCsv() {
    downloadCsvFile({
      content: buildReconciliationCsv(rows, findings),
      fileName: `claims-reconciliation-${new Date().toISOString().slice(0, 10)}.csv`,
    });
  }

  async function exportCorrespondence(submissionId?: string) {
    if (actionBusy || !isAdmin) return;
    actionBusy = true;
    error = null;
    try {
      const content = await buildClaimCorrespondenceCsv(getSurreal(), submissionId);
      downloadCsvFile({ content, fileName: submissionId ? reviewCopy.creditorCorrespondenceFile : reviewCopy.caseCorrespondenceFile });
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
    } finally {
      actionBusy = false;
    }
  }

  $effect(() => {
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      if (loadedForDb === db || busy) return;
      void (async () => {
        try {
          const me = await loadCurrentUser(getSurreal());
          if (me) {
            actorName = me.displayName && !me.displayName.includes("@") ? me.displayName : claimLabels.zh.roles.administrator;
            isAdmin = me.isAdmin;
            currentUserId = me.id;
          }
        } catch {
          // actor 解析失败不阻塞加载，落库仍记录「管理人」。
        }
        await reload();
        if (isAdmin && loadedForDb === db) {
          try {
            supplementTemplates = await loadSupplementTemplates(getSurreal());
          } catch (cause) {
            error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : reviewCopy.operationFailed;
          }
        }
      })();
    });
  });
</script>

{#snippet content()}
    <header class="header">
      <div class="title-wrap">
        <GitCompareArrows size={18} />
        <h2 id="claims-reconcile-title">{reviewCopy.title}</h2>
      </div>
      <div class="header-actions">
        <button type="button" class="ghost sm" disabled={busy} onclick={() => void reload()}>
          <RefreshCw size={13} />{reviewCopy.refresh}
        </button>
        <button type="button" class="primary sm" disabled={busy || rows.length === 0} onclick={exportCsv}>
          <Download size={13} />{reviewCopy.exportCsv}
        </button>
        {#if isAdmin}
          <button
            type="button"
            class="primary sm"
            disabled={busy || actionBusy || syncBusy || syncUnconfirmed || rows.length === 0}
            onclick={() => void syncToMultidim()}
          >
            <FileSpreadsheet size={13} />{syncBusy ? reviewCopy.syncing : reviewCopy.syncWorkbench}
          </button>
          <button
            type="button"
            class="ghost sm"
            disabled={busy || actionBusy || syncBusy}
            onclick={() => { distOpen = true; }}
          >
            <Calculator size={13} />{reviewCopy.createDistributionSheet}
          </button>
          <button type="button" class="ghost sm" disabled={busy || actionBusy} onclick={() => void exportCorrespondence()}>
            <Download size={13} />{reviewCopy.exportCaseCorrespondence}
          </button>
        {/if}
        {#if layout !== "page"}
          <button type="button" class="icon-btn" aria-label="{reviewCopy.close}" disabled={busy} onclick={() => onclose?.()}>
            <X size={16} />
          </button>
        {/if}
      </div>
    </header>

    {#if reconciliationReady}
    {#if reconciliationReadFailed}
      <p class="hint" role="status">{reviewCopy.lastRead}</p>
    {/if}
    <p class="hint">
      {reviewCopy.comparisonHint(rows.length)}
    </p>

    <div class="filters">
      <button type="button" class="chip" class:active={filter === "all"} onclick={() => (filter = "all")}>
        {reviewCopy.all} {rows.length}
      </button>
      {#each Object.entries(reviewCopy.categories) as [key, label]}
        <button
          type="button"
          class="chip warn"
          class:active={filter === key}
          onclick={() => (filter = key as ReconCategory)}
        >
          {label} {categoryCounts[key as ReconCategory]}
        </button>
      {/each}
    </div>

    <div class="filters">
      <label>
        {reviewCopy.followUp}
        <select bind:value={followUpFilter}>
          <option value="all">{reviewCopy.allStatuses}</option>
          {#each Object.entries(reviewCopy.followUpStates) as [state, label] (state)}
            <option value={state}>{label}</option>
          {/each}
        </select>
      </label>
    </div>
    {/if}

    {#if error}
      <div class="status error" role="alert">{error}</div>
    {/if}
    {#if syncUnconfirmedIssue}
      <div class="status error" role="alert">{writeIssueText(syncUnconfirmedIssue, language)}</div>
    {/if}
    {#if syncNotice}
      <div class="status ok" role="status">{syncNotice}</div>
    {/if}
    {#if actionNotice}<div class="status ok" role="status">{actionNotice}</div>{/if}

    {#if isAdmin && rows.length}
      <section class="batch" aria-label="{reviewCopy.batchAdvance}">
        <div class="form-row">
          <strong>{reviewCopy.batchAdvance}</strong>
          <span>{reviewCopy.selected} {checkedRows.length} {reviewCopy.filings}</span>
          <button type="button" class="secondary sm" disabled={busy || actionBusy || !checkedRows.length || checkedRows.some((row) => row.portal_stage !== "submitted")}
            onclick={() => void batchProgress("accepted")}>{reviewCopy.batchAccept}</button>
          <button type="button" class="secondary sm" disabled={busy || actionBusy || !checkedRows.length
            || checkedRows.some((row) => row.paper?.check === "pending" || (row.portal_stage !== "accepted" && row.portal_stage !== "needs_info"))}
            onclick={() => void batchProgress("under_review")}>{reviewCopy.batchReview}</button>
          <button type="button" class="ghost sm" disabled={busy || actionBusy || !checkedRows.length}
            onclick={() => { checkedIds = []; }}>{reviewCopy.clearSelection}</button>
        </div>
        <details open={openCourtBatch}>
          <summary>{reviewCopy.uncontestedOrders}</summary>
          <div class="form-row">
            <button type="button" class="secondary sm" disabled={busy || actionBusy || !courtCandidates.length}
              onclick={() => { checkedIds = courtCandidates.flatMap((row) => row.submission_id ? [row.submission_id] : []); }}>
              {reviewCopy.selectConfirmable(courtCandidates.length)}
            </button>
            <button type="button" class="ghost sm" disabled={busy || actionBusy || !checkedForCourt} onclick={downloadUndisputedClaims}>
              <Download size={13} />{reviewCopy.generateUncontested}
            </button>
          </div>
          {#if checkedRows.length && !checkedForCourt}
            <p class="muted">{reviewCopy.selectUncontestedHint}</p>
          {/if}
          <form class="form-row" onsubmit={confirmCourtBatch}>
            <label>{reviewCopy.confirmationNumber}<input maxlength="256" required bind:value={rulingNumber} /></label>
            <label>{reviewCopy.rulingDate}<input type="date" required bind:value={ruledAt} /></label>
            <label>{reviewCopy.rulingSummary}<input maxlength="4000" bind:value={rulingSummary} /></label>
            <button type="submit" class="primary sm" disabled={busy || actionBusy || !checkedForCourt}>
              {reviewCopy.recordAndLock}
            </button>
          </form>
          <p class="muted">{reviewCopy.recordAndLockHint}</p>
        </details>
      </section>
    {/if}

    <section class="panel results">
      {#if !reconciliationReady}
        <p class="muted" role="status">{reconciliationReadFailed ? reviewCopy.readUnconfirmed : reviewCopy.loading}</p>
      {:else if busy && rows.length === 0}
        <p class="muted">{reviewCopy.loading}</p>
      {:else if filteredRows.length === 0}
        <p class="muted">{reviewCopy.empty}</p>
      {:else}
        <table class="recon">
          <thead>
            <tr>
              {#if isAdmin}<th scope="col">{reviewCopy.select}</th>{/if}
              <th>{reviewCopy.creditor}</th>
              <th>{reviewCopy.followUpStatus}</th>
              <th class="num">{reviewCopy.filedPrincipal}</th>
              <th class="num">{reviewCopy.filedPenalty}</th>
              <th class="num">{reviewCopy.ledgerPrincipal}</th>
              <th class="num">{reviewCopy.ledgerInterest}</th>
              <th class="num">{reviewCopy.recalculatedInterest}</th>
              <th class="num">{reviewCopy.recalculatedTotal}</th>
              <th>{reviewCopy.differences}</th>
            </tr>
          </thead>
          <tbody>
            {#each filteredRows as row (row.identity_code)}
              {@const reminder = followUp.get(row.roster_id ?? "")}
              <tr class:selected={selected?.identity_code === row.identity_code}>
                {#if isAdmin}
                  <td>
                    {#if row.submission_id && row.portal_stage && row.portal_stage !== "final"}
                      <input type="checkbox" value={row.submission_id} bind:group={checkedIds}
                        aria-label={`${reviewCopy.select}${row.name ?? localizedClaimIdentityHint(language, row.identity_code) ?? reviewCopy.fallbackClaim}`} disabled={actionBusy || busy} />
                    {/if}
                  </td>
                {/if}
                <td>
                  <button type="button" class="creditor ghost sm" disabled={actionBusy} onclick={() => selectRow(row)}>
                    <span class="name">{row.name ?? reviewCopy.offRoster}</span>
                    <span class="code">{localizedClaimIdentityHint(language, row.identity_code) ?? "—"}</span>
                  </button>
                  {#if row.is_late_supplement}<small>{reviewCopy.lateSupplement}</small>{/if}
                </td>
                <td>
                  {#each reminder?.states ?? [] as state (state)}
                    <span class="badge">{reviewCopy.followUpStates[state]}</span>
                  {:else}
                    —
                  {/each}
                  {#if reminder?.dueAt}
                    <time class="meta" datetime={reminder.dueAt}>{fmtTime(reminder.dueAt)} UTC</time>
                  {/if}
                </td>
                <td class="num">{row.submission_id ? fmtAmount(row.declared_principal) : reviewCopy.notFiled}</td>
                <td class="num">{row.submission_id ? fmtAmount(row.declared_penalty) : ""}</td>
                <td class="num">{fmtAmount(row.book_principal)}</td>
                <td class="num">{fmtAmount(row.book_interest)}</td>
                <td class="num">{row.calculation ? fmtAmount(row.calculation.total_interest) : reviewCopy.notCalculated}</td>
                <td class="num">{row.calculation ? fmtAmount(row.calculation.total_amount) : ""}</td>
                <td>
                  {#if row.categories.length === 0}
                    <span class="badge ok">{reviewCopy.matched}</span>
                  {:else}
                    {#each row.categories as c}
                      <span class="badge">{reviewCopy.categories[c]}</span>
                    {/each}
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>

    {#if selected}
      <section class="panel detail">
        <h3>{reviewCopy.details} {selected.name ?? localizedClaimIdentityHint(language, selected.identity_code) ?? reviewCopy.creditor}</h3>
        {#if isAdmin && selected.submission_id}
          <button type="button" class="ghost sm" disabled={actionBusy || busy} onclick={() => {
            if (selected?.submission_id) void exportCorrespondence(selected.submission_id);
          }}>
            <Download size={13} />{reviewCopy.exportCreditorCorrespondence}
          </button>
        {/if}
        {#if selected.submission_id}
          {#if selected.paper}
            <p><strong>{reviewCopy.paperLabel}</strong> · {reviewCopy.paperReceived} {selected.paper.received} ({selected.paper.zone})
              {#if selected.paper.review} · {reviewCopy.paperReview}{/if}</p>
          {/if}
          {#if reconciliationReady && selected.paper && selected.roster_id && isAdmin && slug && selected.portal_stage}
            {#key slug + selected.submission_id}
              <PaperAdditions allowVerification {slug} roster={selected.roster_id} submission={selected.submission_id} onupdated={()=>void reload(true)} />
            {/key}
          {/if}
          <h4 id="claim-items-heading">{reviewCopy.claimItems}</h4>
          {#if selected.claim_items.length > 0}
            <div class="claim-items">
              <table aria-labelledby="claim-items-heading">
                <thead>
                  <tr>
                    <th scope="col">{reviewCopy.claimName}</th>
                    <th scope="col">{reviewCopy.nature}</th>
                    <th scope="col" class="num">{reviewCopy.principal}</th>
                    <th scope="col" class="num">{reviewCopy.fixedInterest}</th>
                    <th scope="col" class="num">{reviewCopy.penalty}</th>
                    <th scope="col">{reviewCopy.priorityClaim}</th>
                    <th scope="col">{reviewCopy.note}</th>
                  </tr>
                </thead>
                <tbody>
                  {#each selected.claim_items as item}
                    <tr>
                      <td>{item.title ?? "—"}</td>
                      <td>{item.nature ? labels.nature[item.nature] : "—"}</td>
                      <td class="num">{fmtAmount(item.principal)}</td>
                      <td class="num">{fmtAmount(item.fixed_interest)}</td>
                      <td class="num">{fmtAmount(item.penalty)}</td>
                      <td>{language === "zh" ? formatClaimPrioritySummary(item) : [item.collateral_tag && (reviewCopy.collateral + " " + item.collateral_tag), item.priority_claim].filter(Boolean).join("; ") || "—"}</td>
                      <td>{item.note ?? "—"}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {:else}
            <p class="muted">{reviewCopy.noItems}</p>
          {/if}
          {#if selected.declared_fixed_interest !== null}
            <p class="muted">{reviewCopy.fixedInterestTotal} {fmtAmount(selected.declared_fixed_interest)}</p>
          {/if}

          <h4>{reviewCopy.attachments}{selected.attachments.length} {reviewCopy.attachmentCount}</h4>
          <ul class="claim-files">
            {#each selected.attachments as attachment (attachment.id)}
              <li>
                <span class="file-info">
                  <strong title={attachment.content_type ?? undefined}>{attachment.file_name ?? reviewCopy.unnamedAttachment}</strong>
                  <span class="muted">
                    {attachment.attachment_type ? labels.attachment[attachment.attachment_type] : reviewCopy.otherAttachment}
                    · {fmtFileSize(attachment.byte_size)}
                    {#if attachment.uploaded_at}
                      · <time datetime={attachment.uploaded_at}>{paperTime(attachment.uploaded_at,language)}</time>
                    {/if}
                  </span>
                </span>
                <button type="button" class="ghost sm" disabled={downloadingId !== null}
                  aria-label={`${reviewCopy.download}${attachment.file_name ?? reviewCopy.claimAttachment}`}
                  onclick={() => void downloadAttachment(attachment)}>
                  <Download size={13} />{downloadingId === attachment.id ? reviewCopy.downloading : reviewCopy.download}
                </button>
              </li>
            {:else}
              <li class="muted">{reviewCopy.noAttachments}</li>
            {/each}
          </ul>
          {#if downloadError}<p class="status error" role="alert">{downloadError}</p>{/if}
        {/if}
        <div class="detail-grid">
          <div>
            <h4>{reviewCopy.rateSegments} {selected.calculation ? reviewCopy.ruleVersion(selected.calculation.rule_version) : ""}</h4>
            {#if selected.calculation?.segments?.length}
              <div class="rate-segments"><table class="segments">
                <thead>
                  <tr>{#if selected.calculation.inputs.mode === "per_item"}<th>{reviewCopy.item}</th>{/if}<th>{reviewCopy.start}</th><th>{reviewCopy.endExclusive}</th><th class="num">{reviewCopy.days}</th><th class="num">{reviewCopy.basis}</th><th class="num">{reviewCopy.annualRate}</th><th class="num">{reviewCopy.interest}</th></tr>
                </thead>
                <tbody>
                  {#each selected.calculation.segments as seg}
                    <tr>
                      {#if typeof seg.item_index === "number"}<td>{reviewCopy.ordinal} {seg.item_index + 1} {reviewCopy.filings}</td>{/if}
                      <td>{segText(seg, "start")}</td>
                      <td>{segText(seg, "end")}</td>
                      <td class="num">{segText(seg, "days")}</td>
                      <td class="num">{segText(seg, "base")}</td>
                      <td class="num">{segText(seg, "annual_rate")}</td>
                      <td class="num">{segText(seg, "interest")}</td>
                    </tr>
                  {/each}
                </tbody>
              </table></div>
              <p class="muted">
                {reviewCopy.interest} {fmtAmount(selected.calculation.total_interest)} {reviewCopy.plusPenalty} {fmtAmount(selected.calculation.penalty_amount)}
                = {fmtAmount(selected.calculation.total_amount)} · {fmtTime(selected.calculation.calculated_at)}
              </p>
            {:else}
              <p class="muted">{selected.submission_id ? reviewCopy.noSnapshot : reviewCopy.noFilingForCalc}</p>
            {/if}
            {#if selected.claim_items.length && selected.submission_id}
              <section aria-labelledby="claim-item-interest-title">
                <h4 id="claim-item-interest-title">{reviewCopy.itemCalculation}</h4>
                <p class="muted">{reviewCopy.itemCalculationHint}</p>
                <!-- svelte-ignore a11y_no_noninteractive_tabindex (键盘用户可横向滚动重算表) -->
                <div class="claim-items" role="region" aria-labelledby="claim-item-interest-title" tabindex="0">
                  <table>
                    <thead><tr><th>{reviewCopy.itemName}</th><th>{reviewCopy.nature}</th><th>{money.label(reviewCopy.principalInput)}</th><th>{reviewCopy.interestStart}</th><th>{reviewCopy.interestEnd}</th><th>{reviewCopy.decimalRate}</th><th>{reviewCopy.calculationResult}</th></tr></thead>
                    <tbody>
                      {#each selected.claim_items as item, index}
                        {@const override = itemOverrides[index]}
                        {@const result = itemRecalculation?.items.find((entry) => entry.item_index === index)}
                        {@const label = item.title || `${reviewCopy.ordinal}${index + 1}${reviewCopy.claimSuffix}`}
                        <tr>
                          <td>{label}</td><td>{item.nature ? labels.nature[item.nature] : "—"}</td><td class="num">{fmtAmount(item.principal)}</td>
                          {#if override && (item.principal ?? 0) > 0}
                            <td><input aria-label={`${label}${reviewCopy.interestStart}`} type="date" bind:value={override.start} disabled={recalcBusy || busy} oninput={() => { itemRecalculation = null; }} /></td>
                            <td><input aria-label={`${label}${reviewCopy.interestEnd}`} type="date" bind:value={override.end} disabled={recalcBusy || busy} oninput={() => { itemRecalculation = null; }} /></td>
                            <td><input aria-label={`${label}${reviewCopy.annualRate}`} class="item-rate" type="number" min="0" step="any" bind:value={override.annualRate} disabled={recalcBusy || busy} oninput={() => { itemRecalculation = null; }} /></td>
                            <td>{#if result}
                              {result.days_total} {reviewCopy.daysLabel} {result.annual_rate === null ? reviewCopy.segmentRates : segText(result, "annual_rate")} · {fmtAmount(result.total_interest)}
                            {:else}—{/if}</td>
                          {:else}
                            <td colspan="4" class="muted">{reviewCopy.noPositivePrincipal}</td>
                          {/if}
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
                <div class="item-recalc-actions">
                  <button type="button" class="secondary sm" disabled={recalcBusy || actionBusy || busy || !selected.claim_items.some((item) => (item.principal ?? 0) > 0)}
                    onclick={() => void recalcItemsSelected()}>{reviewCopy.saveItemCalculation}</button>
                  {#if itemRecalculation}
                    <button type="button" class="primary sm" disabled={!canFillItemInterest || recalcBusy || actionBusy || busy}
                      onclick={fillItemInterest}>{reviewCopy.useItemInterest}</button>
                  {/if}
                </div>
              </section>
            {/if}
            {#if selected.roster_id}
            <div class="decision-box">
              <h4>{reviewCopy.claimTransfer}</h4>
              {#each selectedTransfers as transfer}
                <p>{transfer.notice_date} · {transfer.original_creditor_name} → {transfer.transferee_name} · {fmtAmount(transfer.transfer_amount)}</p>
              {/each}
              {#if selected.transfer_identity_pending}
                <p>{reviewCopy.assigneeMissing}</p>
                {#if isAdmin}
                  <form class="form-row" onsubmit={submitTransfer}>
                    <label>{reviewCopy.assigneeId}<input required maxlength="128" autocomplete="off" bind:value={bindingCode} /></label>
                    <button type="submit" class="secondary sm" disabled={actionBusy}>{reviewCopy.linkAssignee}</button>
                  </form>
                {/if}
              {:else if isAdmin}
                {#if transferForm}
                  <form class="decision-fields" onsubmit={submitTransfer}>
                    <label>{reviewCopy.assigneeName}<input required maxlength="512" bind:value={transferForm.name} /></label>
                    <label>{reviewCopy.assigneeType}<select bind:value={transferForm.subjectType}>
                      <option value="enterprise">{reviewCopy.organization}</option><option value="person">{reviewCopy.individual}</option>
                    </select></label>
                    <label>{reviewCopy.optionalAssigneeId}<input maxlength="128" autocomplete="off" bind:value={transferForm.identityCode} /></label>
                    <label>{money.label(reviewCopy.transferAmount)}<input required type="number" min="0.01" step="0.01" bind:value={transferForm.amount} /></label>
                    <label>{reviewCopy.noticeDate}<input required type="date" bind:value={transferForm.noticeDate} /></label>
                    <label>{reviewCopy.optionalNote}<input maxlength="1000" bind:value={transferForm.note} /></label>
                    <p class="muted">{reviewCopy.fullTransferHint}</p>
                    <div class="form-row">
                      <button type="submit" class="primary sm" disabled={actionBusy}>{reviewCopy.confirmTransfer}</button>
                      <button type="button" class="ghost sm" onclick={() => { transferForm = null; }} disabled={actionBusy}>{reviewCopy.cancel}</button>
                    </div>
                  </form>
                {:else}
                  <button type="button" class="secondary sm" disabled={actionBusy} onclick={() => {
                    transferForm = { name: "", subjectType: selected?.subject_type === "enterprise" ? "enterprise" : "person",
                      identityCode: "", noticeDate: "", note: "",
                      amount: selected?.latest_decision ? selected.latest_decision.confirmed_principal
                        + selected.latest_decision.confirmed_interest + selected.latest_decision.confirmed_penalty : undefined };
                  }}>{reviewCopy.openTransfer}</button>
                {/if}
              {/if}
            </div>
          {/if}

          {#if selected.submission_id}
              <button type="button" class="ghost sm" disabled={recalcBusy || actionBusy} onclick={() => void recalcSelected()}>
                <RefreshCw size={13} />{recalcBusy ? reviewCopy.recalculating : reviewCopy.recalculate}
              </button>
            {/if}
          </div>

          <div>
            <h4>{reviewCopy.adminDecision}</h4>
            <div class="form-row">
              <label>
                {reviewCopy.status}
                <select bind:value={findingState}>
                  {#each Object.entries(reviewCopy.findingStates) as [value, label]}
                    <option {value}>{label}</option>
                  {/each}
                </select>
              </label>
              <button type="button" class="primary sm" disabled={actionBusy} onclick={() => void saveConclusion()}>
                {reviewCopy.saveConclusion}
              </button>
            </div>
            <textarea
              rows="3"
              maxlength="4096"
              placeholder="{reviewCopy.conclusionPlaceholder}"
              bind:value={findingNote}
            ></textarea>
            {#if findingFor(selected)?.updated_at}
              <p class="muted">
                {reviewCopy.lastUpdated}{findingFor(selected)!.updated_by ?? "?"} · {fmtTime(findingFor(selected)!.updated_at)}
              </p>
            {/if}

            <h4>{reviewCopy.publicProgress}</h4>
            <p>{selected.portal_stage ? labels.progress[selected.portal_stage] : reviewCopy.notSubmitted}</p>
            {#if selected.is_late_supplement}
              <h4>{reviewCopy.lateReviewFee}</h4>
              {#if isAdmin}
                <div class="form-row">
                  <label>{reviewCopy.feeStatus}<select bind:value={feeStatus}>
                    {#each Object.entries(labels.fee) as [value, label] (value)}
                      <option {value}>{label}</option>
                    {/each}
                  </select></label>
                  <label>{reviewCopy.publicNote}<input maxlength="1000" bind:value={feeNote} /></label>
                  <button class="secondary sm" type="button" disabled={actionBusy} onclick={() => void updateFee()}>{reviewCopy.recordFee}</button>
                </div>
              {:else}
                <p>{selected.supplement_fee_status ? labels.fee[selected.supplement_fee_status] : reviewCopy.pendingRecord}</p>
              {/if}
            {/if}
            {#if selected.latest_decision}
              {@const decision = selected.latest_decision}
              <div class="decision-box">
                <div class="meta">
                  {reviewCopy.latestPublished}{decision.version}
                  {#if decision.published_at}· {fmtTime(decision.published_at)} UTC{/if}
                </div>
                <p>
                  {reviewCopy.publishedPrincipal} {fmtAmount(decision.confirmed_principal)} {reviewCopy.publishedInterest} {fmtAmount(decision.confirmed_interest)} {reviewCopy.publishedPenalty} {fmtAmount(decision.confirmed_penalty)} {reviewCopy.publishedTotal} {fmtAmount(decision.confirmed_principal + decision.confirmed_interest + decision.confirmed_penalty)} {reviewCopy.publishedUnconfirmed} {fmtAmount(decision.unconfirmed_amount)}
                </p>
                {#if decision.approved_by}<p class="muted">{reviewCopy.reviewed} {fmtTime(decision.approved_at)} UTC</p>{/if}
                {#if decision.reason}
                  <p class="muted">{reviewCopy.reason}{decision.reason}</p>
                {/if}
                {#if decision.temporary_voting_weight !== undefined}
                  <p>{reviewCopy.provisionalVotingAmount} {fmtAmount(decision.temporary_voting_weight)}{decision.temporary_voting_note ? ` · ${decision.temporary_voting_note}` : ""}</p>
                {/if}
              </div>
            {/if}
            {#if nextStage && isAdmin}
              <button type="button" class="secondary sm" disabled={actionBusy || (nextStage === "under_review" && selected.paper?.check === "pending")} onclick={() => void updateProgress()}>
                {nextStage === "accepted" ? reviewCopy.accept : reviewCopy.moveToReview}
              </button>
            {/if}

            {#if canDraft}
              <h4>{requirePartnerApproval ? reviewCopy.draftAndReview : reviewCopy.publicDecision}</h4>
              {#if requirePartnerApproval && selectedDraft}
                <p>{selectedDraft.status === "returned" ? reviewCopy.draftReturned : `${reviewCopy.decisionDraftPrefix}${selectedDraft.version}${reviewCopy.pendingReview}`}</p>
                {#if selectedDraft.review_comment}<p>{reviewCopy.reviewNote} {selectedDraft.review_comment}</p>{/if}
              {/if}
              <fieldset class="decision-form" disabled={actionBusy || draftingLocked}>
              {#if decisionsByItem.length}
                <label class="choice"><input type="checkbox" bind:checked={useItemDecisions} />{reviewCopy.itemReview}</label>
              {/if}
              {#if useItemDecisions}
                {#each decisionsByItem as item (item.item_index)}
                  <fieldset class="item-decision">
                    <legend>{item.title}</legend>
                    <div class="decision-fields">
                      <label>{reviewCopy.decisionNature}<select bind:value={item.nature}>
                        {#each Object.entries(labels.nature) as [value, label] (value)}<option {value}>{label}</option>{/each}
                      </select></label>
                      {#each itemAmountFields as [field, label] (field)}
                        <label>{label}<input type="number" min="0" step="0.01" bind:value={item[field]} /></label>
                      {/each}
                      <label>{reviewCopy.collateral}<input maxlength="256" bind:value={item.collateral_tag} /></label>
                      <label>{reviewCopy.votingClass}<input maxlength="120" bind:value={item.voting_group} /></label>
                    </div>
                    {#if item.nature === "secured" || item.nature === "construction_priority"}
                      <label class="choice"><input type="checkbox" bind:checked={item.waived_priority} />{reviewCopy.waivedPriority}</label>
                    {/if}
                  </fieldset>
                {/each}
              {:else}
                <div class="decision-fields">
                  <label>{reviewCopy.confirmedPrincipal} <input type="number" min="0" step="0.01" bind:value={confirmedPrincipal} /></label>
                  <label>{reviewCopy.confirmedInterest} <input type="number" min="0" step="0.01" bind:value={confirmedInterest} /></label>
                  <label>{reviewCopy.confirmedPenalty} <input type="number" min="0" step="0.01" bind:value={confirmedPenalty} /></label>
                  <label>{reviewCopy.unconfirmedAmount} <input type="number" min="0" step="0.01" bind:value={unconfirmedAmount} /></label>
                </div>
              {/if}
              <label>{reviewCopy.votingAmountArticle}<input type="number" min="0" step="0.01" bind:value={temporaryVotingWeight} /></label>
              <p class="muted">{reviewCopy.votingAmountHint}</p>
              <label>{reviewCopy.votingBasis}<input maxlength="4000" bind:value={temporaryVotingNote} /></label>
              <label>{reviewCopy.publicReason} <textarea rows="3" maxlength="4000" bind:value={decisionReason}></textarea></label>
              {#if !draftingLocked}
                <button type="button" class="primary sm" disabled={!decisionReason.trim() || (canPublish && reviewId !== "" && reviewStatus === "adjusted")} onclick={() => void publishDecision()}>
                  {requirePartnerApproval ? reviewCopy.submitDraft : reviewCopy.publishDecision}
                </button>
              {/if}
              </fieldset>
              {#if requirePartnerApproval && isAdmin && selectedDraft?.status === "pending_approval"}
                <label>{reviewCopy.reviewNotes}<textarea rows="2" maxlength="4000" bind:value={reviewComment}></textarea></label>
                <div class="form-row">
                  <button class="primary sm" type="button" disabled={actionBusy || !draftingLocked} onclick={() => void reviewDraft("approved")}>{reviewCopy.approveDraft}</button>
                  <button class="secondary sm" type="button" disabled={actionBusy || !reviewComment.trim()} onclick={() => void reviewDraft("returned")}>{reviewCopy.returnDraft}</button>
                </div>
                {#if !draftingLocked}<p class="muted">{reviewCopy.reviewerHint}</p>{/if}
              {/if}
            {/if}

            <h4>{reviewCopy.objectionReview}</h4>
            {#each disputed as objection (idStr(objection.id))}
              {@const canReview = objection.status === "pending" || objection.status === "litigation_pending"}
              {@const canRegisterLawsuit = selected.latest_decision !== null && selected.portal_stage !== "final"
                && objection.status !== "withdrawn"}
              <article class="decision-box">
                <strong>{objection.objector_name} · {objection.kind === "self" ? reviewCopy.ownObjection : reviewCopy.otherObjection} · {labels.objection[objection.status]}</strong>
                <p>{objection.grounds}</p>
                {#if objection.requested_amount != null}<p>{reviewCopy.requestedAmount} {fmtAmount(objection.requested_amount)}</p>{/if}
                {#if objection.manager_reply}<p>{reviewCopy.publicReply} {objection.manager_reply}</p>{/if}
                {#if objection.lawsuit_case_no}<p>{reviewCopy.caseReference} {objection.lawsuit_case_no}</p>{/if}
                {#if isAdmin && selected.portal_stage !== "final" && (canReview || canRegisterLawsuit)}
                  {#if reviewId === idStr(objection.id)}
                    <label>{reviewCopy.resolutionMethod}<select bind:value={reviewStatus}>
                      {#if canReview}
                        <option value="upheld">{reviewCopy.upholdDecision}</option>
                        {#if selected.latest_decision}
                          <option value="adjusted">{requirePartnerApproval ? reviewCopy.recordAdjustment : reviewCopy.publishAdjustment}</option>
                        {/if}
                        <option value="withdrawn">{reviewCopy.withdrawObjection}</option>
                      {/if}
                      {#if canRegisterLawsuit}
                        <option value="litigation_pending">{objection.status === "litigation_pending" ? reviewCopy.updateLawsuit : reviewCopy.recordLawsuit}</option>
                      {/if}
                    </select></label>
                    <label>{reviewCopy.administratorReply}<textarea rows="2" maxlength="4000" bind:value={managerReply} placeholder="{reviewCopy.noPersonalInfo}"></textarea></label>
                    {#if reviewStatus === "litigation_pending" || lawsuitCaseNo}
                      <label>{reviewCopy.lawsuitReference}<input maxlength="256" bind:value={lawsuitCaseNo} /></label>
                    {/if}
                    {#if reviewStatus === "adjusted"}
                      <p class="muted">{requirePartnerApproval ? reviewCopy.adjustmentReviewRequired
                        : reviewCopy.adjustmentHint}</p>
                    {/if}
                    <div class="form-row">
                      <button type="button" class="primary sm" disabled={actionBusy} onclick={() => void reviewObjection(objection)}>{reviewCopy.saveObjection}</button>
                      <button type="button" class="ghost sm" disabled={actionBusy} onclick={() => { reviewId = ""; }}>{reviewCopy.cancel}</button>
                    </div>
                  {:else}
                    <button type="button" class="secondary sm" disabled={actionBusy} onclick={() => startReview(objection)}>{reviewCopy.handleObjection}</button>
                  {/if}
                {/if}
              </article>
            {:else}
              <p class="muted">{reviewCopy.noObjections}</p>
            {/each}

            <h4>{reviewCopy.correspondence}</h4>
            {#if selected.submission_id}
              {@const thread = supplementsFor(selected)}
              {#if thread.length > 0}
                <ul class="thread">
                  {#each thread as msg (idStr(msg.id))}
                    <li class={msg.direction === "manager_request" ? "from-manager" : "from-creditor"}>
                      <div class="meta">
                        {msg.direction === "manager_request" ? reviewCopy.managerRequest : reviewCopy.creditorReply}
                        · {msg.actor ?? "?"} · {fmtTime(msg.created_at)}
                      </div>
                      <div class="body">{msg.body}</div>
                      {#if msg.due_at}
                        <div class="meta">{reviewCopy.supplementDeadline}{fmtTime(msg.due_at)} UTC</div>
                      {/if}
                    </li>
                  {/each}
                </ul>
              {:else}
                <p class="muted">{reviewCopy.noCorrespondence}</p>
              {/if}
              {#if canRequestSupplement && isAdmin}
                {#if supplementTemplates.length > 0}
                  <label>{reviewCopy.supplementTemplate}
                    <select value={supplementTemplateKey} onchange={(event) => {
                      supplementTemplateKey = event.currentTarget.value;
                      const entry = supplementTemplates.find((item) => item.key === supplementTemplateKey);
                      if (entry) supplementBody = entry.body;
                    }}>
                      <option value="">{reviewCopy.noTemplate}</option>
                      {#each supplementTemplates as template (template.key)}
                        <option value={template.key}>{template.label}</option>
                      {/each}
                    </select>
                  </label>
                {/if}
                <textarea
                  rows="2"
                  maxlength="4000"
                  placeholder="{reviewCopy.requestPlaceholder}"
                  bind:value={supplementBody}
                ></textarea>
                <label>{reviewCopy.supplementDeadlineLocal}<input type="datetime-local" bind:value={supplementDueAt} /></label>
                {#if selectedTemplate}
                  <button type="button" class="ghost sm" disabled={actionBusy || !supplementBody.trim() || supplementBody.trim() === selectedTemplate.body} onclick={() => void saveTemplate()}>
                    {reviewCopy.saveTemplateBody}
                  </button>
                {/if}
                <button type="button" class="primary sm" disabled={actionBusy || supplementBody.trim().length === 0} onclick={() => void sendRequest()}>
                  <Send size={13} />{reviewCopy.sendRequest}
                </button>
              {/if}
            {:else}
              <p class="muted">{reviewCopy.noFilingForRequest}</p>
            {/if}
          </div>
        </div>
      </section>
    {/if}
    {#if distOpen}
      <div class="overlay nested" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) distOpen = false; }}>
        <div class="dialog wide" role="dialog" aria-modal="true" tabindex="-1"
          use:modalDialog={{ onescape: () => { distOpen = false; } }}
          aria-label="{reviewCopy.distributionTitle}">
          <header class="header">
            <div class="title-wrap"><Calculator size={18} /><h2>{reviewCopy.distribution}</h2></div>
            <button type="button" class="icon-btn" aria-label="{reviewCopy.closeDistribution}" onclick={() => { distOpen = false; }}><X size={16} /></button>
          </header>
          <DistributionExecutionPanel canEdit={isAdmin} {slug} {onupdated} />
        </div>
      </div>
    {/if}
{/snippet}

{#if layout === "page"}
  <section class="dialog page-layout" aria-labelledby="claims-reconcile-title" lang={localeTag(language)}>
    {@render content()}
  </section>
{:else}
<div class="overlay" role="presentation" onclick={(event) => { if (event.target === event.currentTarget && !busy) onclose?.(); }}>
  <div
    class="dialog wide"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    use:modalDialog={{ onescape: () => !busy && onclose?.() }}
    aria-labelledby="claims-reconcile-title" lang={localeTag(language)}
  >
    {@render content()}
  </div>
</div>
{/if}

<style>
  .decision-form { border: 0; margin: 0; padding: 0; min-width: 0; display: grid; gap: 8px; }
  .batch { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-control); }
  .batch summary { cursor: pointer; font-weight: 650; padding: 6px 0; }
  .batch .form-row { flex-wrap: wrap; }
  .decision-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 145px), 1fr)); gap: 6px 12px; }
  .item-decision { border: 1px solid var(--border); border-radius: var(--radius-control); padding: 8px; min-width: 0; }
  .choice { display: flex; align-items: center; gap: 6px; }
  input[type="checkbox"] { width: auto; }
  .dialog.page-layout {
    box-sizing: border-box;
    min-width: 0;
    overflow-wrap: anywhere;
    width: 100%;
    max-width: none;
    max-height: none;
    overflow: visible;
    box-shadow: none;
    border: 1px solid var(--border);
  }

  .overlay {
    position: fixed;
    inset: 0;
    background: rgb(15 23 42 / 0.45);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 3vh 2vw;
    z-index: 60;
  }

  .dialog {
    background: var(--surface-2);
    color: var(--text-1);
    border-radius: 12px;
    box-shadow: 0 20px 60px rgb(0 0 0 / 0.25);
    padding: 20px 24px;
    width: min(860px, 96vw);
    max-height: 92vh;
    overflow-y: auto;
  }

  .dialog.wide {
    width: min(1180px, 96vw);
  }

  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 16px;
    margin-bottom: 8px;
  }

  .title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .header h2 {
    font-size: 16px;
    margin: 0;
  }

  .header-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }

  .hint, .muted {
    color: var(--text-2);
    font-size: 13px;
    line-height: 1.6;
  }

  .filters {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin: 8px 0;
  }

  .chip {
    border: 1px solid var(--border);
    background: transparent;
    border-radius: 999px;
    padding: 3px 10px;
    font-size: 12px;
    cursor: pointer;
    color: inherit;
  }

  .chip.active {
    background: var(--text-1);
    color: var(--surface-2);
  }

  .panel {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px 14px;
    margin-top: 12px;
  }

  .panel h3 {
    margin: 0 0 8px;
    font-size: 13px;
  }

  .panel h4 {
    margin: 12px 0 6px;
    font-size: 12px;
    color: var(--text-3);
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }

  th, td {
    text-align: left;
    padding: 5px 8px;
    border-bottom: 1px solid var(--border);
  }

  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  tbody tr {
    cursor: pointer;
  }

  tbody tr:hover {
    background: rgb(148 163 184 / 0.08);
  }

  tbody tr.selected {
    background: rgb(59 130 246 / 0.1);
  }

  .creditor .name {
    display: block;
    font-weight: 500;
  }

  .creditor .code {
    font-size: 11px;
    color: var(--text-3);
    font-family: ui-monospace, monospace;
  }

  .badge {
    display: inline-block;
    padding: 1px 7px;
    margin-right: 4px;
    border-radius: 999px;
    font-size: 11px;
    background: rgb(251 146 60 / 0.15);
    color: #c2410c;
    border: 1px solid rgb(251 146 60 / 0.4);
  }

  .badge.ok {
    background: rgb(34 197 94 / 0.12);
    color: var(--success);
    border-color: rgb(34 197 94 / 0.35);
  }

  .results, .claim-items, .rate-segments { overflow-x: auto; }
  .claim-items table { min-width: 630px; overflow-wrap: anywhere; }
  .claim-items tbody tr { cursor: default; }
  .claim-items .num { white-space: nowrap; }
  .claim-files { list-style: none; margin: 0; padding: 0; }
  .claim-files li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 8px;
    border-bottom: 1px solid var(--border);
  }
  .claim-files button { flex: none; }
  .file-info { display: grid; gap: 3px; overflow-wrap: anywhere; }

  .detail-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 16px;
  }
  .detail-grid > div { min-width: 0; }
  .item-rate { width: 6.5em; }
  .item-recalc-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }

  @media (max-width: 720px) {
    .dialog.page-layout { padding: 12px; }
    .detail-grid { grid-template-columns: minmax(0, 1fr); }
    .form-row, .claim-files li { flex-wrap: wrap; }
    .form-row label, .form-row select, input, button, .filters label, .file-info {
      min-width: 0;
      max-width: 100%;
      box-sizing: border-box;
    }
    button { white-space: normal; }
    .batch { grid-template-columns: minmax(0, 1fr); }
  }

  .form-row {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    margin-bottom: 8px;
  }

  .form-row label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--text-3);
  }

  select, textarea {
    font: inherit;
    font-size: 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 8px;
    background: var(--surface-2);
    color: inherit;
    width: 100%;
    box-sizing: border-box;
  }

  .form-row select {
    width: auto;
  }

  textarea {
    resize: vertical;
    margin-bottom: 8px;
  }

  .thread {
    list-style: none;
    margin: 0 0 10px;
    padding: 0;
    max-height: 160px;
    overflow-y: auto;
  }

  .thread li {
    border-radius: 6px;
    padding: 6px 9px;
    margin-bottom: 6px;
    font-size: 12px;
  }

  .thread .from-manager {
    background: rgb(59 130 246 / 0.08);
    border-left: 3px solid var(--primary);
  }

  .thread .from-creditor {
    background: rgb(34 197 94 / 0.08);
    border-left: 3px solid #22c55e;
  }

  .thread .meta {
    color: var(--text-3);
    font-size: 11px;
    margin-bottom: 2px;
  }

  .thread .body {
    white-space: pre-wrap;
    word-break: break-word;
  }

  button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 11px;
    font-size: 12px;
    cursor: pointer;
    background: var(--surface-2);
    color: inherit;
  }

  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  button.primary {
    background: var(--text-1);
    color: var(--surface-2);
    border-color: var(--text-1);
  }

  button.icon-btn {
    border: none;
    background: transparent;
    padding: 4px;
  }

  .status.error {
    border: 1px solid rgb(239 68 68 / 0.4);
    background: rgb(239 68 68 / 0.08);
    color: var(--error);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 12px;
    margin-top: 8px;
  }

  .status.ok {
    border: 1px solid rgb(34 197 94 / 0.4);
    background: rgb(34 197 94 / 0.08);
    color: var(--success);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 12px;
    margin-top: 8px;
  }

  .decision-box {
    border: 1px solid var(--border);
    background: rgb(59 130 246 / 0.05);
    border-radius: 6px;
    padding: 8px 10px;
    margin-bottom: 8px;
    font-size: 12px;
  }

  .decision-box p {
    margin: 4px 0 0;
  }

  .overlay.nested {
    z-index: 70;
  }

</style>
