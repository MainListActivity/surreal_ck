<script lang="ts">
  import { modalDialog } from "../lib/modal-dialog";
  import { Calculator, Download, FileSpreadsheet, GitCompareArrows, RefreshCw, Send, X } from "@lucide/svelte";
  import { onMount } from "svelte";
  import { DateTime } from "surrealdb";
  import { roundCents } from "@surreal-ck/shared/claims-interest";
  import {
    CLAIM_ATTACHMENT_LABELS,
    CLAIM_NATURE_LABELS,
    CLAIM_OBJECTION_STATUS_LABELS,
    CLAIM_PROGRESS_LABELS,
    SUPPLEMENT_FEE_STATUS_LABELS,
    type SupplementFeeStatus,
    claimIdentityHint,
    formatClaimPortalTime,
    formatClaimPrioritySummary,
    type ClaimItemDecision,
  } from "@surreal-ck/shared/claims-portal";
  import { authFetch, OidcExpiredError } from "../lib/api";
  import { recalculateSubmission, recalculateSubmissionItems, type ItemInterestOverride, type RecalculateItemsResult } from "../lib/claims-interest";
  import { syncClaimsToMultidimSheets } from "../lib/claims-multidim-sync";
  import DistributionExecutionPanel from "./DistributionExecutionPanel.svelte";
  import {
    CLAIM_FOLLOW_UP_LABELS,
    FINDING_STATE_LABELS,
    RECON_CATEGORY_LABELS,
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

  let { slug, onclose, layout = "modal", openCourtBatch = false, onupdated }: {
    slug?: string;
    onclose?: () => void;
    layout?: "modal" | "page";
    openCourtBatch?: boolean;
    onupdated?: () => void;
  } = $props();

  let busy = $state(false);
  let error = $state<string | null>(null);
  let rows = $state<ReconRow[]>([]);
  let findings = $state<ReconFinding[]>([]);
  let supplements = $state<ClaimSupplement[]>([]);
  let objections = $state<ReconObjection[]>([]);
  let selected = $state<ReconRow | null>(null);
  let actorName = $state("管理人");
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
  const itemAmountFields = [
    ["confirmed_principal", "确认本金"],
    ["confirmed_interest", "确认利息"],
    ["confirmed_penalty", "确认违约金"],
    ["unconfirmed_amount", "不予确认金额"],
  ] as const;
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
    if (!isAdmin || syncBusy || busy || rows.length === 0) return;
    syncBusy = true;
    syncNotice = null;
    error = null;
    try {
      const res = await syncClaimsToMultidimSheets(
        getSurreal(),
        { rows, findings },
        { getWorkspaceQuotaView: quotaViewProvider() },
      );
      syncNotice = `已同步至多维表格台账：更新/写入 ${res.syncedCreditors} 户债权人（《${res.creditorsSheetLabel}》）、${res.syncedClaims} 笔申报记录（《${res.claimsSheetLabel}》）。`;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      syncBusy = false;
    }
  }

  function fmtAmount(value: number | null | undefined): string {
    return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "—";
  }

  function fmtFileSize(bytes: number | null): string {
    if (bytes === null) return "大小未知";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }

  async function downloadAttachment(attachment: ReconAttachment) {
    if (downloadingId) return;
    downloadError = "";
    if (!slug) {
      downloadError = "当前工作区缺少地址标识，无法下载附件。";
      return;
    }
    downloadingId = attachment.id;
    try {
      const response = await authFetch(
        `/api/workspaces/${encodeURIComponent(slug)}/claims-portal/attachments/${encodeURIComponent(attachment.id)}/download`,
        { cache: "no-store", credentials: "omit" },
      );
      if (response.ok) {
        downloadFile(await response.blob(), attachment.file_name ?? "申报附件");
      } else {
        const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
        const message = body?.error?.message;
        downloadError = message && /\p{Script=Han}/u.test(message) ? message : "附件下载失败，请稍后重试。";
      }
    } catch (cause) {
      downloadError = cause instanceof OidcExpiredError ? "登录已失效，请重新登录后下载。" : "附件下载失败，请稍后重试。";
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
    decisionReason = decision?.reason ?? "经管理人审查确认";
    temporaryVotingWeight = decision?.temporary_voting_weight;
    temporaryVotingNote = decision?.temporary_voting_note ?? "";
    useItemDecisions = Boolean(decision?.item_decisions?.length);
    const previous = new Map(decision?.item_decisions?.map((item) => [item.item_index, item]));
    decisionsByItem = (row?.claim_items ?? []).map((item, index) => {
      const saved = previous.get(index);
      return saved ? { ...saved }
        : { item_index: index, title: item.title ?? `第 ${index + 1} 笔债权`, nature: item.nature ?? "other", collateral_tag: item.collateral_tag };
    });
  }

  function decisionDraft(): ClaimDecisionDraft {
    let itemDecisions: ClaimItemDecision[] | undefined;
    if (useItemDecisions) {
      itemDecisions = decisionsByItem.map((item) => {
        const { confirmed_principal, confirmed_interest, confirmed_penalty, unconfirmed_amount } = item;
        if (confirmed_principal === undefined || confirmed_interest === undefined
          || confirmed_penalty === undefined || unconfirmed_amount === undefined) {
          throw new Error("请填写每笔债权的四项金额，无金额时填写 0");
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
    if (cause.message.includes("unresolved objections")) return "选中申报中有待复核异议或未结诉讼，请刷新";
    if (cause.message.includes("court ruling: only published")) return "有申报已推进到其他状态，请刷新后重新选择";
    if (cause.message.includes("claim decision: version changed")) return "已有新的结论版本，请刷新后重试";
    if (cause.message.includes("partner approval required")) return "案件已启用四眼复核，请先提交拟稿";
    if (cause.message.includes("separate approver required")) return "请由另一名管理人负责人复核签发";
    if (cause.message.includes("claim draft: submission changed")) return "申报已更新，请经办人重新核对并提交拟稿";
    if (cause.message.includes("claim draft: invalid")) return "拟稿或案件进度已变化，请刷新后重试";
    if (cause.message.includes("claim objection: revised decision required")) return "请先发布异议提出后的调整结论，再登记本次调整";
    if (cause.message.includes("claim transfer: full")) return "请填写该户全部在册金额。部分转让需先拆分债权份额";
    if (cause.message.includes("claim transfer: roster changed")) return "名册或受让人识别码已变化，请刷新后核对";
    if (cause.message.includes("creditor_roster_identity_code_unique")) return "受让人识别码已在名册中，请先核对相关债权";
    if (cause.message.includes("claim decision: item coverage mismatch")) return "申报明细已变更，请刷新后逐笔审定";
    if (cause.message.includes("claim objection: invalid review")) return "当前申报进度与异议处理方式不匹配，请刷新";
    return /^(请|异议已更新|审查结论已有|部分申报状态已变更|未能)/u.test(cause.message) ? cause.message : fallback;
  }

  async function publishDecision() {
    if (!selected?.submission_id || !canDraft || actionBusy || (requirePartnerApproval && draftingLocked)) return;
    actionBusy = true;
    error = null;
    try {
      if (requirePartnerApproval) {
        await submitClaimDecisionDraft(getSurreal(), selected.submission_id, decisionDraft(), currentUserId);
        actionNotice = "已提交拟稿，待另一名管理人负责人复核签发";
      } else {
        await publishClaimDecision(getSurreal(), selected.submission_id, decisionDraft());
      }
      await reload();
      resetDecision(selected);
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, "未能保存审查结论，请核对填写内容");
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
      actionNotice = status === "approved" ? "已复核签发审查结论" : "拟稿已退回";
      reviewComment = "";
      await reload();
      resetDecision(selected);
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, "拟稿复核失败，请刷新后重试");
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
      actionNotice = "已登记逾期补充申报审查费";
      await reload();
    } catch (cause) {
      error = actionError(cause, "未能保存审查费状态");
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
        actionNotice = "转让已登记，旧申报链接及原收款账户已失效。请为受让人重新签发链接、核对收款账户并同步多维台账。";
      } else {
        await bindTransferredCreditor(getSurreal(), selected.roster_id, bindingCode);
        bindingCode = "";
        actionNotice = "受让人身份已绑定。请重新签发申报链接并核对收款账户。";
      }
      await reload();
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, "未能登记转让或绑定受让人，请核对名册");
    } finally {
      actionBusy = false;
    }
  }

  async function reload(preserveDecision = false) {
    busy = true;
    error = null;
    try {
      const db = getSurreal();
      const data = await loadReconciliation(db);
      rows = data.rows;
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
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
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
      error = actionError(cause, "异议处理失败，请核对填写内容");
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
      actionNotice = `已将 ${checkedIds.length} 笔申报推进为「${CLAIM_PROGRESS_LABELS[stage]}」`;
      await reload();
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, "未能批量推进状态，请刷新后重试");
    } finally {
      actionBusy = false;
    }
  }

  function downloadUndisputedClaims() {
    if (!checkedForCourt) return;
    downloadCsvFile({ content: buildUndisputedClaimsCsv(checkedRows), fileName: "无异议债权表.csv" });
  }

  async function confirmCourtBatch(event: SubmitEvent) {
    event.preventDefault();
    if (!isAdmin || actionBusy || !checkedForCourt) return;
    actionBusy = true;
    error = null;
    actionNotice = "";
    try {
      await registerClaimsConfirmation(getSurreal(), { ruling_number: rulingNumber, ruled_at: ruledAt, summary: rulingSummary }, checkedRows);
      actionNotice = `已登记法院确认裁定并锁定 ${checkedRows.length} 笔债权`;
      checkedIds = [];
      rulingNumber = "";
      ruledAt = "";
      rulingSummary = "";
      await reload();
      onupdated?.();
    } catch (cause) {
      error = actionError(cause, "法院裁定未能登记，请核对裁定和所选申报");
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
        error = `重算失败：${res.error.code} · ${res.error.message}`;
      } else {
        itemRecalculation = null;
        await reload();
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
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
        if (selected?.submission_id === submissionId) error = `分项重算失败：${result.error.message}`;
        return;
      }
      await reload(true);
      if (selected?.submission_id === submissionId && idStr(selected.calculation?.id) === result.calculation_id) {
        itemRecalculation = result;
      }
    } catch (cause) {
      if (selected?.submission_id === submissionId) error = actionError(cause, "未能保存分项重算快照，请重试");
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
    actionNotice = "已填入分项重算利息，请核对逐笔审定金额";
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
      error = cause instanceof Error ? cause.message : String(cause);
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
      error = cause instanceof Error ? cause.message : String(cause);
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
      error = cause instanceof Error ? cause.message : String(cause);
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
      error = cause instanceof Error ? cause.message : String(cause);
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
      downloadCsvFile({ content, fileName: submissionId ? "债权往来-单人.csv" : "债权往来-全案.csv" });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      actionBusy = false;
    }
  }

  onMount(async () => {
    try {
      const me = await loadCurrentUser(getSurreal());
      if (me) {
        actorName = me.displayName && !me.displayName.includes("@") ? me.displayName : "管理人";
        isAdmin = me.isAdmin;
        currentUserId = me.id;
      }
    } catch {
      // actor 解析失败不阻塞加载，落库仍记录「管理人」。
    }
    await reload();
    if (isAdmin) {
      try {
        supplementTemplates = await loadSupplementTemplates(getSurreal());
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
    }
  });
</script>

{#snippet content()}
    <header class="header">
      <div class="title-wrap">
        <GitCompareArrows size={18} />
        <h2 id="claims-reconcile-title">债权对账 · 并排差异</h2>
      </div>
      <div class="header-actions">
        <button type="button" class="ghost sm" disabled={busy} onclick={() => void reload()}>
          <RefreshCw size={13} />刷新
        </button>
        <button type="button" class="primary sm" disabled={busy || rows.length === 0} onclick={exportCsv}>
          <Download size={13} />导出 CSV
        </button>
        {#if isAdmin}
          <button
            type="button"
            class="primary sm"
            disabled={busy || actionBusy || syncBusy || rows.length === 0}
            onclick={() => void syncToMultidim()}
          >
            <FileSpreadsheet size={13} />{syncBusy ? "同步中…" : "同步至多维表格台账"}
          </button>
          <button
            type="button"
            class="ghost sm"
            disabled={busy || actionBusy || syncBusy}
            onclick={() => { distOpen = true; }}
          >
            <Calculator size={13} />生成破产财产分配测算表
          </button>
          <button type="button" class="ghost sm" disabled={busy || actionBusy} onclick={() => void exportCorrespondence()}>
            <Download size={13} />导出全案往来
          </button>
        {/if}
        {#if layout !== "page"}
          <button type="button" class="icon-btn" aria-label="关闭" disabled={busy} onclick={() => onclose?.()}>
            <X size={16} />
          </button>
        {/if}
      </div>
    </header>

    <p class="hint">
      每债权人一行：申报（债权人自述）/ 账面（企业台账聚合）/ 重算（interest-rules/v1 最新快照）三列并排。
      差异类别限四类；管理人结论与补充往返按债权人持久化。导出行数 = 下方债权人行数（{rows.length}）。
    </p>

    <div class="filters">
      <button type="button" class="chip" class:active={filter === "all"} onclick={() => (filter = "all")}>
        全部 {rows.length}
      </button>
      {#each Object.entries(RECON_CATEGORY_LABELS) as [key, label]}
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
        门户催办
        <select bind:value={followUpFilter}>
          <option value="all">所有状态</option>
          {#each Object.entries(CLAIM_FOLLOW_UP_LABELS) as [state, label] (state)}
            <option value={state}>{label}</option>
          {/each}
        </select>
      </label>
    </div>

    {#if error}
      <div class="status error" role="alert">{error}</div>
    {/if}
    {#if syncNotice}
      <div class="status ok" role="status">{syncNotice}</div>
    {/if}
    {#if actionNotice}<div class="status ok" role="status">{actionNotice}</div>{/if}

    {#if isAdmin && rows.length}
      <section class="batch" aria-label="批量推进状态">
        <div class="form-row">
          <strong>批量推进状态</strong>
          <span>已选 {checkedRows.length} 笔</span>
          <button type="button" class="secondary sm" disabled={busy || actionBusy || !checkedRows.length || checkedRows.some((row) => row.portal_stage !== "submitted")}
            onclick={() => void batchProgress("accepted")}>批量受理</button>
          <button type="button" class="secondary sm" disabled={busy || actionBusy || !checkedRows.length
            || checkedRows.some((row) => row.portal_stage !== "accepted" && row.portal_stage !== "needs_info")}
            onclick={() => void batchProgress("under_review")}>批量进入审查</button>
          <button type="button" class="ghost sm" disabled={busy || actionBusy || !checkedRows.length}
            onclick={() => { checkedIds = []; }}>清空选择</button>
        </div>
        <details open={openCourtBatch}>
          <summary>《无异议债权表》与法院确认裁定</summary>
          <div class="form-row">
            <button type="button" class="secondary sm" disabled={busy || actionBusy || !courtCandidates.length}
              onclick={() => { checkedIds = courtCandidates.flatMap((row) => row.submission_id ? [row.submission_id] : []); }}>
              选中全部可确认申报（{courtCandidates.length}）
            </button>
            <button type="button" class="ghost sm" disabled={busy || actionBusy || !checkedForCourt} onclick={downloadUndisputedClaims}>
              <Download size={13} />生成《无异议债权表》
            </button>
          </div>
          {#if checkedRows.length && !checkedForCourt}
            <p class="muted">请仅勾选已出结论且异议和诉讼均已处理的申报。</p>
          {/if}
          <form class="form-row" onsubmit={confirmCourtBatch}>
            <label>确认裁定文号<input maxlength="256" required bind:value={rulingNumber} /></label>
            <label>裁定日期<input type="date" required bind:value={ruledAt} /></label>
            <label>裁定摘要（选填）<input maxlength="4000" bind:value={rulingSummary} /></label>
            <button type="submit" class="primary sm" disabled={busy || actionBusy || !checkedForCourt}>
              登记裁定并锁定所选债权
            </button>
          </form>
          <p class="muted">收到法院确认裁定后登记文号与日期。保存后锁定所选申报及其已发布结论。</p>
        </details>
      </section>
    {/if}

    <section class="panel">
      {#if busy && rows.length === 0}
        <p class="muted">加载中…</p>
      {:else if filteredRows.length === 0}
        <p class="muted">还没有可对账的债权人。请先在首页「案件办理」导入债权人名册，并签发填报链接收集申报。</p>
      {:else}
        <table class="recon">
          <thead>
            <tr>
              {#if isAdmin}<th scope="col">选择</th>{/if}
              <th>债权人</th>
              <th>催办状态</th>
              <th class="num">申报本金</th>
              <th class="num">申报违约金</th>
              <th class="num">账面本金</th>
              <th class="num">账面利息</th>
              <th class="num">重算利息</th>
              <th class="num">重算合计</th>
              <th>差异</th>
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
                        aria-label={`选择${row.name ?? claimIdentityHint(row.identity_code) ?? "该债权"}`} disabled={actionBusy || busy} />
                    {/if}
                  </td>
                {/if}
                <td>
                  <button type="button" class="creditor ghost sm" disabled={actionBusy} onclick={() => selectRow(row)}>
                    <span class="name">{row.name ?? "（无名册）"}</span>
                    <span class="code">{claimIdentityHint(row.identity_code) ?? "—"}</span>
                  </button>
                  {#if row.is_late_supplement}<small>逾期补充申报</small>{/if}
                </td>
                <td>
                  {#each reminder?.states ?? [] as state (state)}
                    <span class="badge">{CLAIM_FOLLOW_UP_LABELS[state]}</span>
                  {:else}
                    —
                  {/each}
                  {#if reminder?.dueAt}
                    <time class="meta" datetime={reminder.dueAt}>{fmtTime(reminder.dueAt)} UTC</time>
                  {/if}
                </td>
                <td class="num">{row.submission_id ? fmtAmount(row.declared_principal) : "未申报"}</td>
                <td class="num">{row.submission_id ? fmtAmount(row.declared_penalty) : ""}</td>
                <td class="num">{fmtAmount(row.book_principal)}</td>
                <td class="num">{fmtAmount(row.book_interest)}</td>
                <td class="num">{row.calculation ? fmtAmount(row.calculation.total_interest) : "未重算"}</td>
                <td class="num">{row.calculation ? fmtAmount(row.calculation.total_amount) : ""}</td>
                <td>
                  {#if row.categories.length === 0}
                    <span class="badge ok">一致</span>
                  {:else}
                    {#each row.categories as c}
                      <span class="badge">{RECON_CATEGORY_LABELS[c]}</span>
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
        <h3>明细 · {selected.name ?? claimIdentityHint(selected.identity_code) ?? "债权人"}</h3>
        {#if isAdmin && selected.submission_id}
          <button type="button" class="ghost sm" disabled={actionBusy || busy} onclick={() => {
            if (selected?.submission_id) void exportCorrespondence(selected.submission_id);
          }}>
            <Download size={13} />导出此人往来
          </button>
        {/if}
        {#if selected.submission_id}
          <h4 id="claim-items-heading">申报分笔明细</h4>
          {#if selected.claim_items.length > 0}
            <div class="claim-items">
              <table aria-labelledby="claim-items-heading">
                <thead>
                  <tr>
                    <th scope="col">债权名称</th>
                    <th scope="col">性质</th>
                    <th scope="col" class="num">本金</th>
                    <th scope="col" class="num">固定利息</th>
                    <th scope="col" class="num">违约金</th>
                    <th scope="col">担保或优先受偿权主张</th>
                    <th scope="col">备注</th>
                  </tr>
                </thead>
                <tbody>
                  {#each selected.claim_items as item}
                    <tr>
                      <td>{item.title ?? "—"}</td>
                      <td>{item.nature ? CLAIM_NATURE_LABELS[item.nature] : "—"}</td>
                      <td class="num">{fmtAmount(item.principal)}</td>
                      <td class="num">{fmtAmount(item.fixed_interest)}</td>
                      <td class="num">{fmtAmount(item.penalty)}</td>
                      <td>{formatClaimPrioritySummary(item)}</td>
                      <td>{item.note ?? "—"}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {:else}
            <p class="muted">这份申报暂无分笔明细。</p>
          {/if}
          {#if selected.declared_fixed_interest !== null}
            <p class="muted">申报固定利息合计 ¥{fmtAmount(selected.declared_fixed_interest)}</p>
          {/if}

          <h4>申报附件（{selected.attachments.length} 份）</h4>
          <ul class="claim-files">
            {#each selected.attachments as attachment (attachment.id)}
              <li>
                <span class="file-info">
                  <strong title={attachment.content_type ?? undefined}>{attachment.file_name ?? "未命名附件"}</strong>
                  <span class="muted">
                    {attachment.attachment_type ? CLAIM_ATTACHMENT_LABELS[attachment.attachment_type] : "其他材料"}
                    · {fmtFileSize(attachment.byte_size)}
                    {#if attachment.uploaded_at}
                      · <time datetime={attachment.uploaded_at}>{formatClaimPortalTime(attachment.uploaded_at)}（北京时间）</time>
                    {/if}
                  </span>
                </span>
                <button type="button" class="ghost sm" disabled={downloadingId !== null}
                  aria-label={`下载 ${attachment.file_name ?? "申报附件"}`}
                  onclick={() => void downloadAttachment(attachment)}>
                  <Download size={13} />{downloadingId === attachment.id ? "下载中…" : "下载"}
                </button>
              </li>
            {:else}
              <li class="muted">暂无申报附件。</li>
            {/each}
          </ul>
          {#if downloadError}<p class="status error" role="alert">{downloadError}</p>{/if}
        {/if}
        <div class="detail-grid">
          <div>
            <h4>重算分段 {selected.calculation ? `（${selected.calculation.rule_version}）` : ""}</h4>
            {#if selected.calculation?.segments?.length}
              <table class="segments">
                <thead>
                  <tr>{#if selected.calculation.inputs.mode === "per_item"}<th>分项</th>{/if}<th>起</th><th>止（不含）</th><th class="num">天数</th><th class="num">基数</th><th class="num">年利率</th><th class="num">利息</th></tr>
                </thead>
                <tbody>
                  {#each selected.calculation.segments as seg}
                    <tr>
                      {#if typeof seg.item_index === "number"}<td>第 {seg.item_index + 1} 笔</td>{/if}
                      <td>{segText(seg, "start")}</td>
                      <td>{segText(seg, "end")}</td>
                      <td class="num">{segText(seg, "days")}</td>
                      <td class="num">{segText(seg, "base")}</td>
                      <td class="num">{segText(seg, "annual_rate")}</td>
                      <td class="num">{segText(seg, "interest")}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
              <p class="muted">
                利息 {fmtAmount(selected.calculation.total_interest)} + 违约金 {fmtAmount(selected.calculation.penalty_amount)}
                = {fmtAmount(selected.calculation.total_amount)} · {fmtTime(selected.calculation.calculated_at)}
              </p>
            {:else}
              <p class="muted">{selected.submission_id ? "尚无重算快照。" : "无申报，不可重算。"}</p>
            {/if}
            {#if selected.claim_items.length && selected.submission_id}
              <section aria-labelledby="claim-item-interest-title">
                <h4 id="claim-item-interest-title">逐笔分项止息重算</h4>
                <p class="muted">留空沿用申报计息条件。每笔止息日均以法院裁定受理日为上限。</p>
                <!-- svelte-ignore a11y_no_noninteractive_tabindex (键盘用户可横向滚动重算表) -->
                <div class="claim-items" role="region" aria-labelledby="claim-item-interest-title" tabindex="0">
                  <table>
                    <thead><tr><th>名称</th><th>性质</th><th>本金（元）</th><th>起息日</th><th>止息日</th><th>年利率（小数）</th><th>重算结果</th></tr></thead>
                    <tbody>
                      {#each selected.claim_items as item, index}
                        {@const override = itemOverrides[index]}
                        {@const result = itemRecalculation?.items.find((entry) => entry.item_index === index)}
                        {@const label = item.title || `第 ${index + 1} 笔债权`}
                        <tr>
                          <td>{label}</td><td>{item.nature ? CLAIM_NATURE_LABELS[item.nature] : "—"}</td><td class="num">{fmtAmount(item.principal)}</td>
                          {#if override && (item.principal ?? 0) > 0}
                            <td><input aria-label={`${label}起息日`} type="date" bind:value={override.start} disabled={recalcBusy || busy} oninput={() => { itemRecalculation = null; }} /></td>
                            <td><input aria-label={`${label}止息日`} type="date" bind:value={override.end} disabled={recalcBusy || busy} oninput={() => { itemRecalculation = null; }} /></td>
                            <td><input aria-label={`${label}年利率`} class="item-rate" type="number" min="0" step="any" bind:value={override.annualRate} disabled={recalcBusy || busy} oninput={() => { itemRecalculation = null; }} /></td>
                            <td>{#if result}
                              {result.days_total} 天 · {result.annual_rate === null ? "分段利率（见上表）" : segText(result, "annual_rate")} · {fmtAmount(result.total_interest)} 元
                            {:else}—{/if}</td>
                          {:else}
                            <td colspan="4" class="muted">无正本金</td>
                          {/if}
                        </tr>
                      {/each}
                    </tbody>
                  </table>
                </div>
                <div class="item-recalc-actions">
                  <button type="button" class="secondary sm" disabled={recalcBusy || actionBusy || busy || !selected.claim_items.some((item) => (item.principal ?? 0) > 0)}
                    onclick={() => void recalcItemsSelected()}>分项重算并保存快照</button>
                  {#if itemRecalculation}
                    <button type="button" class="primary sm" disabled={!canFillItemInterest || recalcBusy || actionBusy || busy}
                      onclick={fillItemInterest}>将分项利息填入逐笔审定</button>
                  {/if}
                </div>
              </section>
            {/if}
            {#if selected.roster_id}
            <div class="decision-box">
              <h4>债权转让登记</h4>
              {#each selectedTransfers as transfer}
                <p>{transfer.notice_date} · {transfer.original_creditor_name} → {transfer.transferee_name} · ¥{fmtAmount(transfer.transfer_amount)}</p>
              {/each}
              {#if selected.transfer_identity_pending}
                <p>受让人身份待绑定。绑定后请重新签发申报链接，并请受让人登记收款账户。</p>
                {#if isAdmin}
                  <form class="form-row" onsubmit={submitTransfer}>
                    <label>受让人识别码<input required maxlength="128" autocomplete="off" bind:value={bindingCode} /></label>
                    <button type="submit" class="secondary sm" disabled={actionBusy}>绑定受让人</button>
                  </form>
                {/if}
              {:else if isAdmin}
                {#if transferForm}
                  <form class="decision-fields" onsubmit={submitTransfer}>
                    <label>受让人名称<input required maxlength="512" bind:value={transferForm.name} /></label>
                    <label>受让人主体<select bind:value={transferForm.subjectType}>
                      <option value="enterprise">单位</option><option value="person">个人</option>
                    </select></label>
                    <label>受让人识别码（选填）<input maxlength="128" autocomplete="off" bind:value={transferForm.identityCode} /></label>
                    <label>转让金额（元）<input required type="number" min="0.01" step="0.01" bind:value={transferForm.amount} /></label>
                    <label>通知日期<input required type="date" bind:value={transferForm.noticeDate} /></label>
                    <label>备注（选填）<input maxlength="1000" bind:value={transferForm.note} /></label>
                    <p class="muted">完整转让该户在册债权。登记后请重新签发申报链接，并由受让人核对收款账户。</p>
                    <div class="form-row">
                      <button type="submit" class="primary sm" disabled={actionBusy}>确认登记转让</button>
                      <button type="button" class="ghost sm" onclick={() => { transferForm = null; }} disabled={actionBusy}>取消</button>
                    </div>
                  </form>
                {:else}
                  <button type="button" class="secondary sm" disabled={actionBusy} onclick={() => {
                    transferForm = { name: "", subjectType: selected?.subject_type === "enterprise" ? "enterprise" : "person",
                      identityCode: "", noticeDate: "", note: "",
                      amount: selected?.latest_decision ? selected.latest_decision.confirmed_principal
                        + selected.latest_decision.confirmed_interest + selected.latest_decision.confirmed_penalty : undefined };
                  }}>登记债权转让</button>
                {/if}
              {/if}
            </div>
          {/if}

          {#if selected.submission_id}
              <button type="button" class="ghost sm" disabled={recalcBusy || actionBusy} onclick={() => void recalcSelected()}>
                <RefreshCw size={13} />{recalcBusy ? "重算中…" : "重新计算"}
              </button>
            {/if}
          </div>

          <div>
            <h4>管理人结论</h4>
            <div class="form-row">
              <label>
                状态
                <select bind:value={findingState}>
                  {#each Object.entries(FINDING_STATE_LABELS) as [value, label]}
                    <option {value}>{label}</option>
                  {/each}
                </select>
              </label>
              <button type="button" class="primary sm" disabled={actionBusy} onclick={() => void saveConclusion()}>
                保存结论
              </button>
            </div>
            <textarea
              rows="3"
              maxlength="4096"
              placeholder="对该债权人差异的结论（内部字段，债权人不可见）"
              bind:value={findingNote}
            ></textarea>
            {#if findingFor(selected)?.updated_at}
              <p class="muted">
                最近更新：{findingFor(selected)!.updated_by ?? "?"} · {fmtTime(findingFor(selected)!.updated_at)}
              </p>
            {/if}

            <h4>对外申报进度</h4>
            <p>{selected.portal_stage ? CLAIM_PROGRESS_LABELS[selected.portal_stage] : "未提交"}</p>
            {#if selected.is_late_supplement}
              <h4>逾期补充申报审查费（第 56 条）</h4>
              {#if isAdmin}
                <div class="form-row">
                  <label>缴费状态<select bind:value={feeStatus}>
                    {#each Object.entries(SUPPLEMENT_FEE_STATUS_LABELS) as [value, label] (value)}
                      <option {value}>{label}</option>
                    {/each}
                  </select></label>
                  <label>对外说明（选填）<input maxlength="1000" bind:value={feeNote} /></label>
                  <button class="secondary sm" type="button" disabled={actionBusy} onclick={() => void updateFee()}>登记审查费</button>
                </div>
              {:else}
                <p>{selected.supplement_fee_status ? SUPPLEMENT_FEE_STATUS_LABELS[selected.supplement_fee_status] : "待登记"}</p>
              {/if}
            {/if}
            {#if selected.latest_decision}
              {@const decision = selected.latest_decision}
              <div class="decision-box">
                <div class="meta">
                  最新已发布审查结论 v{decision.version}
                  {#if decision.published_at}· {fmtTime(decision.published_at)} UTC{/if}
                </div>
                <p>
                  确认本金 ¥{fmtAmount(decision.confirmed_principal)} ·
                  利息 ¥{fmtAmount(decision.confirmed_interest)} ·
                  违约金 ¥{fmtAmount(decision.confirmed_penalty)} ·
                  合计确认 ¥{fmtAmount(decision.confirmed_principal + decision.confirmed_interest + decision.confirmed_penalty)} ·
                  未确认 ¥{fmtAmount(decision.unconfirmed_amount)}
                </p>
                {#if decision.approved_by}<p class="muted">已复核签发 · {fmtTime(decision.approved_at)} UTC</p>{/if}
                {#if decision.reason}
                  <p class="muted">理由：{decision.reason}</p>
                {/if}
                {#if decision.temporary_voting_weight !== undefined}
                  <p>临时无担保表决权总额 ¥{fmtAmount(decision.temporary_voting_weight)}{decision.temporary_voting_note ? ` · ${decision.temporary_voting_note}` : ""}</p>
                {/if}
              </div>
            {/if}
            {#if nextStage && isAdmin}
              <button type="button" class="secondary sm" disabled={actionBusy} onclick={() => void updateProgress()}>
                {nextStage === "accepted" ? "受理申报" : "进入审查"}
              </button>
            {/if}

            {#if canDraft}
              <h4>{requirePartnerApproval ? "管理人拟稿与复核签发" : "对外审查结论"}</h4>
              {#if requirePartnerApproval && selectedDraft}
                <p>{selectedDraft.status === "returned" ? "拟稿已退回" : `拟稿 v${selectedDraft.version} 待复核`}</p>
                {#if selectedDraft.review_comment}<p>复核意见 · {selectedDraft.review_comment}</p>{/if}
              {/if}
              <fieldset class="decision-form" disabled={actionBusy || draftingLocked}>
              {#if decisionsByItem.length}
                <label class="choice"><input type="checkbox" bind:checked={useItemDecisions} />逐笔审定</label>
              {/if}
              {#if useItemDecisions}
                {#each decisionsByItem as item (item.item_index)}
                  <fieldset class="item-decision">
                    <legend>{item.title}</legend>
                    <div class="decision-fields">
                      <label>审定性质<select bind:value={item.nature}>
                        {#each Object.entries(CLAIM_NATURE_LABELS) as [value, label] (value)}<option {value}>{label}</option>{/each}
                      </select></label>
                      {#each itemAmountFields as [field, label] (field)}
                        <label>{label}<input type="number" min="0" step="0.01" bind:value={item[field]} /></label>
                      {/each}
                      <label>担保物标签<input maxlength="256" bind:value={item.collateral_tag} /></label>
                      <label>重整表决组<input maxlength="120" bind:value={item.voting_group} /></label>
                    </div>
                    {#if item.nature === "secured" || item.nature === "construction_priority"}
                      <label class="choice"><input type="checkbox" bind:checked={item.waived_priority} />已放弃优先受偿权</label>
                    {/if}
                  </fieldset>
                {/each}
              {:else}
                <div class="decision-fields">
                  <label>确认本金 <input type="number" min="0" step="0.01" bind:value={confirmedPrincipal} /></label>
                  <label>确认利息 <input type="number" min="0" step="0.01" bind:value={confirmedInterest} /></label>
                  <label>确认违约金 <input type="number" min="0" step="0.01" bind:value={confirmedPenalty} /></label>
                  <label>未确认金额 <input type="number" min="0" step="0.01" bind:value={unconfirmedAmount} /></label>
                </div>
              {/if}
              <label>临时无担保表决权总额（第 59 条）<input type="number" min="0" step="0.01" bind:value={temporaryVotingWeight} /></label>
              <p class="muted">填写大于零的金额时，以该户核定的无担保临时表决权总额计票。重整普通债权组同步采用该金额，有财产担保部分按相应分组计票。</p>
              <label>临时表决权依据（选填）<input maxlength="4000" bind:value={temporaryVotingNote} /></label>
              <label>对外理由 <textarea rows="3" maxlength="4000" bind:value={decisionReason}></textarea></label>
              {#if !draftingLocked}
                <button type="button" class="primary sm" disabled={!decisionReason.trim() || (canPublish && reviewId !== "" && reviewStatus === "adjusted")} onclick={() => void publishDecision()}>
                  {requirePartnerApproval ? "提交拟稿复核" : "发布审查确认结论"}
                </button>
              {/if}
              </fieldset>
              {#if requirePartnerApproval && isAdmin && selectedDraft?.status === "pending_approval"}
                <label>复核意见（退回必填）<textarea rows="2" maxlength="4000" bind:value={reviewComment}></textarea></label>
                <div class="form-row">
                  <button class="primary sm" type="button" disabled={actionBusy || !draftingLocked} onclick={() => void reviewDraft("approved")}>复核签发</button>
                  <button class="secondary sm" type="button" disabled={actionBusy || !reviewComment.trim()} onclick={() => void reviewDraft("returned")}>退回拟稿</button>
                </div>
                {#if !draftingLocked}<p class="muted">请由另一名管理人负责人复核签发。</p>{/if}
              {/if}
            {/if}

            <h4>异议复核与确权诉讼（第 58 条）</h4>
            {#each disputed as objection (idStr(objection.id))}
              {@const canReview = objection.status === "pending" || objection.status === "litigation_pending"}
              {@const canRegisterLawsuit = selected.latest_decision !== null && selected.portal_stage !== "final"
                && objection.status !== "withdrawn"}
              <article class="decision-box">
                <strong>{objection.objector_name} · {objection.kind === "self" ? "本人异议" : "他户异议"} · {CLAIM_OBJECTION_STATUS_LABELS[objection.status]}</strong>
                <p>{objection.grounds}</p>
                {#if objection.requested_amount != null}<p>请求确认 ¥{fmtAmount(objection.requested_amount)}</p>{/if}
                {#if objection.manager_reply}<p>对外答复 · {objection.manager_reply}</p>{/if}
                {#if objection.lawsuit_case_no}<p>确权诉讼案号 · {objection.lawsuit_case_no}</p>{/if}
                {#if isAdmin && selected.portal_stage !== "final" && (canReview || canRegisterLawsuit)}
                  {#if reviewId === idStr(objection.id)}
                    <label>处理方式<select bind:value={reviewStatus}>
                      {#if canReview}
                        <option value="upheld">维持原结论</option>
                        {#if selected.latest_decision}
                          <option value="adjusted">{requirePartnerApproval ? "按已签发结论登记调整" : "采纳并发布调整结论"}</option>
                        {/if}
                        <option value="withdrawn">登记异议撤回</option>
                      {/if}
                      {#if canRegisterLawsuit}
                        <option value="litigation_pending">{objection.status === "litigation_pending" ? "更新确权诉讼案号" : "登记提起债权确认之诉"}</option>
                      {/if}
                    </select></label>
                    <label>管理人对外答复<textarea rows="2" maxlength="4000" bind:value={managerReply} placeholder="请勿填写个人识别信息"></textarea></label>
                    {#if reviewStatus === "litigation_pending" || lawsuitCaseNo}
                      <label>确权诉讼案号<input maxlength="256" bind:value={lawsuitCaseNo} /></label>
                    {/if}
                    {#if reviewStatus === "adjusted"}
                      <p class="muted">{requirePartnerApproval ? "请先完成调整结论的拟稿和复核签发，再登记异议处理结果。"
                        : "填写上方调整后结论，保存时一并发布。"}</p>
                    {/if}
                    <div class="form-row">
                      <button type="button" class="primary sm" disabled={actionBusy} onclick={() => void reviewObjection(objection)}>保存异议处理</button>
                      <button type="button" class="ghost sm" disabled={actionBusy} onclick={() => { reviewId = ""; }}>取消</button>
                    </div>
                  {:else}
                    <button type="button" class="secondary sm" disabled={actionBusy} onclick={() => startReview(objection)}>处理异议</button>
                  {/if}
                {/if}
              </article>
            {:else}
              <p class="muted">暂无异议。</p>
            {/each}

            <h4>补充往返</h4>
            {#if selected.submission_id}
              {@const thread = supplementsFor(selected)}
              {#if thread.length > 0}
                <ul class="thread">
                  {#each thread as msg (idStr(msg.id))}
                    <li class={msg.direction === "manager_request" ? "from-manager" : "from-creditor"}>
                      <div class="meta">
                        {msg.direction === "manager_request" ? "管理人要求" : "债权人回复"}
                        · {msg.actor ?? "?"} · {fmtTime(msg.created_at)}
                      </div>
                      <div class="body">{msg.body}</div>
                      {#if msg.due_at}
                        <div class="meta">补正截止：{fmtTime(msg.due_at)} UTC</div>
                      {/if}
                    </li>
                  {/each}
                </ul>
              {:else}
                <p class="muted">暂无往返记录。</p>
              {/if}
              {#if canRequestSupplement && isAdmin}
                {#if supplementTemplates.length > 0}
                  <label>补正模板
                    <select value={supplementTemplateKey} onchange={(event) => {
                      supplementTemplateKey = event.currentTarget.value;
                      const entry = supplementTemplates.find((item) => item.key === supplementTemplateKey);
                      if (entry) supplementBody = entry.body;
                    }}>
                      <option value="">不使用模板</option>
                      {#each supplementTemplates as template (template.key)}
                        <option value={template.key}>{template.label}</option>
                      {/each}
                    </select>
                  </label>
                {/if}
                <textarea
                  rows="2"
                  maxlength="4000"
                  placeholder="向债权人发出的补充要求（债权人可在其门户看到并回复）"
                  bind:value={supplementBody}
                ></textarea>
                <label>补正截止（本地时间）<input type="datetime-local" bind:value={supplementDueAt} /></label>
                {#if selectedTemplate}
                  <button type="button" class="ghost sm" disabled={actionBusy || !supplementBody.trim() || supplementBody.trim() === selectedTemplate.body} onclick={() => void saveTemplate()}>
                    保存为模板默认正文
                  </button>
                {/if}
                <button type="button" class="primary sm" disabled={actionBusy || supplementBody.trim().length === 0} onclick={() => void sendRequest()}>
                  <Send size={13} />发出补充要求
                </button>
              {/if}
            {:else}
              <p class="muted">无申报行，无法发起补充往返。</p>
            {/if}
          </div>
        </div>
      </section>
    {/if}
    {#if distOpen}
      <div class="overlay nested" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) distOpen = false; }}>
        <div class="dialog wide" role="dialog" aria-modal="true" tabindex="-1"
          use:modalDialog={{ onescape: () => { distOpen = false; } }}
          aria-label="破产财产分配测算与执行">
          <header class="header">
            <div class="title-wrap"><Calculator size={18} /><h2>分配测算与执行</h2></div>
            <button type="button" class="icon-btn" aria-label="关闭分配测算" onclick={() => { distOpen = false; }}><X size={16} /></button>
          </header>
          <DistributionExecutionPanel canEdit={isAdmin} {slug} {onupdated} />
        </div>
      </div>
    {/if}
{/snippet}

{#if layout === "page"}
  <section class="dialog page-layout" aria-labelledby="claims-reconcile-title">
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
    aria-labelledby="claims-reconcile-title"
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

  .claim-items { overflow-x: auto; }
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
