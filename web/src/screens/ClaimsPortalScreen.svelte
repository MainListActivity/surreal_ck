<script lang="ts">
  import { onMount } from "svelte";
  import { ExternalLink, Megaphone } from "@lucide/svelte";
  import type { CreditorAnnouncementSummary } from "@surreal-ck/shared/creditor-announcements";
  import ClaimsPortalCasePanel from "../components/ClaimsPortalCasePanel.svelte";
  import PublicTurnstile from "../components/PublicTurnstile.svelte";
  import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
  import {
    CLAIM_ATTACHMENT_LABELS,
    CLAIM_NATURE_LABELS,
    CLAIM_PROGRESS_EVENT_LABELS,
    CLAIM_PROGRESS_LABELS,
    MAX_CLAIM_ATTACHMENT_BYTES,
    canAmendClaim,
    claimReceiptNo,
    SUPPLEMENT_FEE_STATUS_LABELS,
    formatClaimPortalTime,
    isClaimNature,
    summarizeClaimItems,
    type ClaimAttachmentType,
    type ClaimItem,
    type ClaimPortalAttachment,
    type ClaimPortalObjection,
    type ClaimPortalSubmission,
    type ClaimPortalSupplement,
    type ClaimPortalTokenStatus,
    type ClaimPortalTransferProvenance,
    type ClaimProgressEvent,
    type ClaimProgressStage,
    type CreditorPayoutAccount,
    type PublishedClaimDecision,
  } from "@surreal-ck/shared/claims-portal";
  import { buildPortalInterestDraft, hasCompleteClaimRateSegment } from "../lib/claims-interest";
  import { claimsPortalTabSession } from "../lib/claims-portal-session";
  import { creditorApiUrl, fetchPublicAnnouncementSummary } from "../lib/creditor-announcements-api";
  import { downloadFile } from "../lib/download-file";
  import { errorCatalog } from "../lib/i18n/errors";
  import { errorsZh } from "../lib/i18n/errors.zh";
  import { currentLocale, localeTag } from "../lib/i18n/locale";

  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  let writeToken = $state("");
  let resetWrite = $state<() => void>(() => {});
  const challengeRequired = import.meta.env.PROD || !!import.meta.env.VITE_TURNSTILE_SITEKEY;

  let { slug, token }: { slug: string; token: string } = $props();

  let announcement = $state<CreditorAnnouncementSummary | null>(null);
  let workspaceName = $state("");
  let caseRecordName = $state<string | null>(null);
  let status = $state<ClaimPortalTokenStatus>();
  let checkingStatus = $state(true);
  const activeStatus = $derived(status?.tokenStatus === "active" ? status : undefined);
  const inactiveStatus = $derived(status && status.tokenStatus !== "active" ? status : undefined);
  const caseName = $derived(activeStatus?.caseName || caseRecordName || announcement?.case_name || workspaceName);
  const initialAnnouncement = new AbortController();
  const pageRequest = new AbortController();
  onMount(() => {
    void fetchPublicAnnouncementSummary(slug, initialAnnouncement.signal).then((summary) => {
      if (!initialAnnouncement.signal.aborted) announcement = summary;
    }).catch(() => undefined);
    void refreshStatus().then(async () => {
      if (pageRequest.signal.aborted || inactiveStatus) return;
      sessionToken = tabSession.read();
      if (sessionToken) await restoreSession();
    }).finally(() => { if (!pageRequest.signal.aborted) checkingStatus = false; });
    const clock = setInterval(() => { now = Date.now(); }, 15_000);
    return () => {
      initialAnnouncement.abort();
      pageRequest.abort();
      clearInterval(clock);
    };
  });

  function applyAnnouncementContext(body: { announcement?: CreditorAnnouncementSummary | null }) {
    if (body.announcement === undefined) return;
    initialAnnouncement.abort();
    announcement = body.announcement;
  }

  type ClaimItemForm = Pick<ClaimItem, "title" | "nature" | "rate_segments"> & {
    key: number;
    principal?: number;
    fixed_interest?: number;
    penalty?: number;
    priority_claim: string;
    collateral_tag: string;
    note: string;
    interest_start: string;
    interest_end: string;
    annual_rate?: number;
  };

  type AmendmentDraft = {
    claimItems: ClaimItem[];
    interestStart: string;
    interestEnd: string;
    statement: string;
    rateAnnual?: number;
    rateSegmentsJson: string;
    savedAt: string;
  };

  let phase = $state<"open" | "form">("open");
  const tabSession = $derived(claimsPortalTabSession(slug, token));
  let sessionToken = $state<string | null>(null);
  let sessionRejected = $state(false);
  let restoreFailed = $state(false);
  let sessionExpiresAt = $state("");
  let now = $state(Date.now());
  let rechecking = $state(false);
  let lateSupplementAcknowledged = $state(false);
  const sessionExpired = $derived(sessionRejected || now >= Date.parse(sessionExpiresAt));
  const sessionText = $derived(currentLocale.current === "en" ? {
    expired: "Your verification session has expired. Verify your identity again to continue.",
    revoked: "This claim filing link has been revoked or replaced. Contact the case administrator for a new link.",
    recheck: "Verify identity again",
    retry: "Retry session recovery",
    recoveryFailed: "Could not restore your session. Check your connection and try again.",
  } : {
    expired: "当前核验会话已到期，请重新核验身份后继续。",
    revoked: "该专属申报链接已作废或已被新链接替换，请联系案件管理人获取新链接。",
    recheck: "重新核验身份",
    retry: "重试恢复会话",
    recoveryFailed: "暂时无法恢复核验会话，请检查网络后重试。",
  });
  $effect(() => {
    if (phase === "form" && sessionExpired && sessionToken) forgetSession();
  });
  const effectiveFilingDeadline = $derived(activeStatus ? activeStatus.effectiveFilingDeadline : announcement?.filing_deadline ?? null);
  const effectiveIsPastFilingDeadline = $derived(!!effectiveFilingDeadline && (activeStatus?.isPastFilingDeadline === true
    || formatClaimPortalTime(new Date(now).toISOString()).slice(0, 10) > effectiveFilingDeadline));
  let busy = $state(false);
  let error = $state<string | null>(null);
  let feedback = $state<string | null>(null);
  let name = $state("");
  let identityCode = $state("");
  let nextItemKey = 0;
  let items = $state<ClaimItemForm[]>([itemForm()]);
  let interestStart = $state("");
  let interestEnd = $state("");
  let statement = $state("");
  let rateAnnual = $state<number>();
  let rateSegmentsJson = $state("");
  const SEGMENTS_PLACEHOLDER = '[{"start":"2024-01-01","end":"2024-07-01","annual_rate":0.05},{"start":"2024-07-01","end":"2025-01-01","annual_rate":0.08}]';
  const attachmentAccept = ".pdf,.png,.jpg,.jpeg,.docx,.xlsx,.xls,.csv,.txt,text/plain";
  const attachmentFormatHint = "支持 PDF、PNG、JPEG/JPG、DOCX、XLSX、XLS、CSV 和 TXT，单文件最大 20MB。";
  const requestFailed = "请求未完成，请检查网络后重试";
  let submission = $state<ClaimPortalSubmission | null>(null);
  let attachments = $state<ClaimPortalAttachment[]>([]);
  let attachmentType = $state<ClaimAttachmentType>("contract");
  let replyAttachmentType = $state<ClaimAttachmentType>("other");
  let supplements = $state<ClaimPortalSupplement[]>([]);
  let progress = $state<{ stage: ClaimProgressStage | null; events: ClaimProgressEvent[] }>({ stage: null, events: [] });
  let decisions = $state<PublishedClaimDecision[]>([]);
  let objections = $state<ClaimPortalObjection[]>([]);
  let transfers = $state<ClaimPortalTransferProvenance[]>([]);
  let payoutAccount = $state<CreditorPayoutAccount | null>(null);
  let requestId = $state("");
  let replyAttachments = $state<string[]>([]);
  let supplementReply = $state("");
  let supplementBusy = $state(false);
  let editing = $state(false);
  const writeBlocked = $derived(sessionExpired || (challengeRequired && !writeToken));
  const submitted = $derived(submission?.status != null && submission.status !== "draft");
  const lateNoticeRequired = $derived(!submitted && effectiveIsPastFilingDeadline);
  const receiptNo = $derived(claimReceiptNo(submission?.id));
  const attachmentsLocked = $derived(submission?.status === "closed" || (submission?.portalStage ?? progress.stage) === "final");
  const amendable = $derived(canAmendClaim(submission?.status, progress.stage) && !attachmentsLocked && !decisions[0]?.itemDecisions?.length);
  const formLocked = $derived(sessionExpired || busy || supplementBusy || (submitted && (!editing || !amendable)));
  const amendmentDraftKey = $derived(submission?.id ? `claims-portal:amendment-draft:v1:${JSON.stringify([slug, submission.id])}` : null);
  const managerRequests = $derived(supplements.filter((row) => row.direction === "manager_request" && row.id));
  const attachmentNames = $derived(new Map(attachments.map((row) => [row.id, row.fileName])));
  const claimItems = $derived(items.map((item): ClaimItem => ({
    title: item.title,
    nature: item.nature,
    principal: item.principal ?? null,
    fixed_interest: item.fixed_interest ?? null,
    penalty: item.penalty ?? null,
    priority_claim: item.priority_claim.trim() || null,
    ...(item.collateral_tag.trim() && { collateral_tag: item.collateral_tag.trim() }),
    note: item.note.trim() || null,
    ...(item.interest_start && { interest_start: item.interest_start }),
    ...(item.interest_end && { interest_end: item.interest_end }),
    ...(item.annual_rate !== undefined && { annual_rate: item.annual_rate }),
    ...(item.rate_segments && { rate_segments: item.rate_segments }),
  })));
  const totals = $derived(summarizeClaimItems(claimItems));

  function itemForm(item?: ClaimItem): ClaimItemForm {
    return {
      key: nextItemKey++,
      title: item?.title ?? "",
      nature: item?.nature ?? "ordinary",
      principal: item?.principal ?? undefined,
      fixed_interest: item?.fixed_interest ?? undefined,
      penalty: item?.penalty ?? undefined,
      priority_claim: item?.priority_claim ?? "",
      collateral_tag: item?.collateral_tag ?? "",
      note: item?.note ?? "",
      interest_start: item?.interest_start ?? "",
      interest_end: item?.interest_end ?? "",
      annual_rate: item?.annual_rate ?? undefined,
      rate_segments: item?.rate_segments,
    };
  }

  function fillForm(saved: ClaimPortalSubmission | null) {
    const legacyItem = saved && (saved.principal != null || saved.fixedInterest != null || saved.penalty != null)
      ? {
          title: "原申报",
          nature: "other" as const,
          principal: saved.principal,
          fixed_interest: saved.fixedInterest,
          penalty: saved.penalty,
          priority_claim: null,
          note: null,
        }
      : undefined;
    items = saved?.claimItems?.length ? saved.claimItems.map(itemForm) : [itemForm(legacyItem)];
    // 计息区间沿用利息引擎的 ISO 日历日。
    interestStart = saved?.interestStart?.slice(0, 10) ?? "";
    interestEnd = saved?.interestEnd?.slice(0, 10) ?? "";
    statement = saved?.statement ?? "";
    const segments = saved?.rateSegments;
    const firstSegment = segments?.[0];
    rateAnnual = firstSegment && (hasCompleteClaimRateSegment(firstSegment) || (!interestEnd && interestStart))
      && typeof firstSegment.annual_rate === "number" ? firstSegment.annual_rate : undefined;
    rateSegmentsJson = segments && segments.length > 1 ? JSON.stringify(segments, null, 2) : "";
  }

  function portalUrl(suffix: string): string {
    return creditorApiUrl(`/api/claims-portal/${encodeURIComponent(slug)}/${encodeURIComponent(token)}${suffix}`);
  }

  function fetchPortal(suffix: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (sessionToken) headers.set("Authorization", `Bearer ${sessionToken}`);
    return fetch(portalUrl(suffix), {
      ...init, headers, signal: init?.signal ?? pageRequest.signal,
      credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    });
  }

  function forgetSession() {
    tabSession.clear();
    sessionToken = null;
  }

  function applyTokenStatus(next: ClaimPortalTokenStatus) {
    if (next.tokenStatus !== "active") {
      forgetSession();
      phase = "open";
    }
    status = next;
  }

  async function refreshStatus() {
    const signal = pageRequest.signal;
    try {
      const response = await fetch(portalUrl("/status"), {
        credentials: "omit", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      if (!response.ok) return;
      const next = await response.json() as ClaimPortalTokenStatus;
      if (signal.aborted || !next.ok) return;
      if (next.tokenStatus === "active" && activeStatus?.effectiveFilingDeadline !== next.effectiveFilingDeadline) {
        lateSupplementAcknowledged = false;
      }
      applyTokenStatus(next);
    } catch {
      // 连接恢复后可继续用核验或提交接口取得最新结果。
    }
  }

  async function readError(res: Response): Promise<string> {
    if (res.status === 429) {
      // 源站可能在英文目录首次加载前就返回限流响应。
      const messages = currentLocale.current === "en"
        ? await import("../lib/i18n/errors.en").then(({ errorsEn }) => errorsEn, () => errorsZh)
        : errorsZh;
      return messages.codes["public-rate-limited"];
    }
    try {
      const body = await res.json() as { error?: { message?: string; code?: string } };
      if (pageRequest.signal.aborted) return "";
      const message = body.error?.message;
      const code = body.error?.code;
      if (code === "claims-session-invalid") {
        forgetSession();
        sessionRejected = true;
        await refreshStatus();
        return "";
      }
      if (code === "claims-late-supplement-acknowledgment-required") {
        lateSupplementAcknowledged = false;
        void refreshStatus();
      }
      if (message && (code === "claims-token-transferred" || code === "claims-token-revoked")) {
        applyTokenStatus({ ok: true, tokenStatus: code === "claims-token-transferred" ? "transferred" : "revoked", message });
        return "";
      }
      return message && /\p{Script=Han}/u.test(message) ? message : `请求失败（${res.status}），请稍后重试`;
    } catch {
      return `请求失败（${res.status}），请稍后重试`;
    }
  }

  function recheckSession() {
    if (busy || supplementBusy) return;
    rechecking = true;
    sessionRejected = true;
    sessionExpiresAt = "";
    error = null;
    name = identityCode = "";
    phase = "open";
  }

  async function enterPortal() {
    const draftId = submission?.id;
    if (!await loadSubmission() || pageRequest.signal.aborted) return false;
    if (!rechecking || draftId !== submission?.id || (submitted && !amendable)) {
      fillForm(submission);
      editing = false;
    }
    rechecking = false;
    sessionRejected = false;
    phase = "form";
    void refreshStatus();
    return true;
  }

  async function restoreSession() {
    if (busy || !sessionToken) return;
    busy = true;
    error = null;
    try {
      await enterPortal();
    } catch {
      // 暂时的网络错误保留当前会话，允许直接重试校验。
    } finally {
      restoreFailed = phase === "open" && sessionToken !== null;
      busy = false;
    }
  }

  async function openSession() {
    if (busy || checkingStatus || inactiveStatus || (challengeRequired && !turnstileToken)) return;
    busy = true;
    error = null;
    try {
      const res = await fetch(portalUrl("/session"), {
        method: "POST",
        credentials: "omit",
        signal: pageRequest.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), identityCode: identityCode.trim(), turnstileToken }),
      });
      if (!res.ok) {
        error = await readError(res);
        return;
      }
      const body = await res.json() as { sessionToken: string; announcement?: CreditorAnnouncementSummary | null };
      if (pageRequest.signal.aborted) return;
      if (typeof body.sessionToken !== "string" || !body.sessionToken) throw new Error("核验会话凭据缺失");
      applyAnnouncementContext(body);
      sessionToken = body.sessionToken;
      tabSession.save(body.sessionToken);
      name = identityCode = "";
      await enterPortal();
    } catch {
      error = requestFailed;
    } finally {
      restoreFailed = phase === "open" && sessionToken !== null;
      if (phase === "open" && !sessionToken) resetTurnstile();
      busy = false;
    }
  }

  async function loadSubmission() {
    const signal = AbortSignal.any([pageRequest.signal, AbortSignal.timeout(8_000)]);
    const res = await fetchPortal("/submission", { signal });
    if (!res.ok) {
      error = await readError(res);
      return false;
    }
    const body = await res.json() as {
      exp: number;
      submission?: ClaimPortalSubmission | null;
      attachments?: ClaimPortalAttachment[];
      supplements?: ClaimPortalSupplement[];
      progress?: typeof progress;
      decisions?: PublishedClaimDecision[];
      objections?: ClaimPortalObjection[];
      transfers?: ClaimPortalTransferProvenance[];
      payoutAccount?: CreditorPayoutAccount | null;
      announcement?: CreditorAnnouncementSummary | null;
      workspaceName?: string;
      caseName?: string | null;
    };
    if (signal.aborted || !sessionToken) return false;
    now = Date.now();
    sessionExpiresAt = new Date(body.exp).toISOString();
    applyAnnouncementContext(body);
    workspaceName = body.workspaceName ?? "";
    caseRecordName = body.caseName ?? null;
    submission = body.submission ?? null;
    attachments = body.attachments ?? [];
    supplements = body.supplements ?? [];
    progress = body.progress ?? { stage: null, events: [] };
    decisions = body.decisions ?? [];
    objections = body.objections ?? [];
    transfers = body.transfers ?? [];
    payoutAccount = body.payoutAccount ?? null;
    if (!managerRequests.some((row) => row.id === requestId)) {
      requestId = managerRequests.at(-1)?.id ?? "";
    }
    return true;
  }

  async function downloadReceipt() {
    now = Date.now();
    if (busy || sessionExpired) return;
    busy = true;
    error = null;
    try {
      const response = await fetchPortal("/submission.pdf", { signal: pageRequest.signal });
      if (!response.ok) {
        error = await readError(response);
        return;
      }
      const filename = receiptNo ? `申报回执-${receiptNo}.pdf` : "申报回执.pdf";
      downloadFile(await response.blob(), filename);
    } catch {
      error = requestFailed;
    } finally {
      busy = false;
    }
  }

  function draftPayload() {
    const parsed = buildPortalInterestDraft({
      annualRate: rateAnnual,
      start: interestStart,
      end: interestEnd,
      segmentsJson: rateSegmentsJson,
    });
    if (!parsed.ok) {
      error = parsed.error;
      return null;
    }
    return { claim_items: claimItems, ...totals, ...parsed.fields, statement: statement.trim() || null };
  }

  async function saveDraft() {
    now = Date.now();
    if (formLocked) return;
    error = null;
    feedback = null;
    if (editing) {
      if (!amendmentDraftKey) {
        error = "未找到申报记录，请重新进入申报门户";
        return;
      }
      const draft: AmendmentDraft = {
        claimItems, interestStart, interestEnd, statement, rateAnnual, rateSegmentsJson, savedAt: new Date().toISOString(),
      };
      try {
        // 已提交的明细仅在重新提交时更新，编辑中的草稿保留在当前标签页。
        sessionStorage.setItem(amendmentDraftKey, JSON.stringify(draft));
        feedback = `草稿已保存到当前标签页 · ${formatClaimPortalTime(draft.savedAt)}`;
      } catch {
        error = "当前标签页无法保存草稿，请重新提交申报以保存修改。";
      }
      return;
    }

    const payload = draftPayload();
    if (!payload) return;
    busy = true;
    try {
      const res = await fetchPortal("/submission", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        error = await readError(res);
        return;
      }
      const body = await res.json() as { submission: ClaimPortalSubmission; announcement?: CreditorAnnouncementSummary | null };
      applyAnnouncementContext(body);
      submission = body.submission;
      feedback = `草稿已保存 · ${formatClaimPortalTime(submission.updatedAt)}`;
    } catch {
      error = requestFailed;
    } finally {
      busy = false;
    }
  }

  async function sendSupplementReply() {
    now = Date.now();
    const text = supplementReply.trim();
    if (busy || supplementBusy || writeBlocked || !requestId || text.length === 0) return;
    supplementBusy = true;
    error = null;
    try {
      const res = await fetchPortal("/submission/supplement", {
        method: "POST",
        headers: { "content-type": "application/json", "x-turnstile-token": writeToken },
        body: JSON.stringify({ body: text, requestId, attachmentIds: replyAttachments }),
      });
      if (!res.ok) {
        error = await readError(res);
        return;
      }
      supplementReply = "";
      replyAttachments = [];
      await loadSubmission();
    } catch {
      error = requestFailed;
    } finally {
      resetWrite();
      supplementBusy = false;
    }
  }

  async function uploadAttachment(file: File | undefined, type: ClaimAttachmentType, includeInReply = false) {
    now = Date.now();
    if (!file || busy || supplementBusy || writeBlocked || attachmentsLocked) return;
    if (file.size > MAX_CLAIM_ATTACHMENT_BYTES) {
      error = "单个附件不得超过 20MB";
      return;
    }
    busy = true;
    error = null;
    try {
      const form = new FormData();
      form.set("attachmentType", type);
      form.set("file", file);
      const res = await fetchPortal("/attachments", {
        method: "POST",
        headers: { "x-turnstile-token": writeToken },
        body: form,
      });
      if (!res.ok) {
        error = await readError(res);
        return;
      }
      if (includeInReply) {
        const body = await res.json() as { attachment?: ClaimPortalAttachment };
        if (body.attachment?.id) replyAttachments = [...replyAttachments, body.attachment.id];
      }
      await loadSubmission();
    } catch {
      error = requestFailed;
    } finally {
      resetWrite();
      busy = false;
    }
  }

  async function submitClaim() {
    now = Date.now();
    if (formLocked || writeBlocked || (lateNoticeRequired && !lateSupplementAcknowledged)) return;
    const payload = draftPayload();
    if (!payload) return;
    busy = true;
    error = null;
    feedback = null;
    try {
      const res = await fetchPortal("/submission/submit", {
        method: "POST",
        headers: { "content-type": "application/json", "x-turnstile-token": writeToken },
        body: JSON.stringify({ ...payload, lateSupplementAcknowledged }),
      });
      if (!res.ok) {
        error = await readError(res);
        return;
      }
      const body = await res.json() as { submission: ClaimPortalSubmission; announcement?: CreditorAnnouncementSummary | null };
      applyAnnouncementContext(body);
      if (editing && amendmentDraftKey) {
        try { sessionStorage.removeItem(amendmentDraftKey); } catch { /* 浏览器可能已禁用存储。 */ }
      }
      submission = body.submission;
      feedback = `${editing ? "申报明细已更新" : "申报已提交"} · ${formatClaimPortalTime(submission.updatedAt)}`;
      editing = false;
      fillForm(submission);
      await loadSubmission();
    } catch {
      error = requestFailed;
    } finally {
      resetWrite();
      busy = false;
    }
  }

  function startEdit() {
    editing = true;
    error = null;
    feedback = null;
    if (!amendmentDraftKey) return;
    try {
      const raw = sessionStorage.getItem(amendmentDraftKey);
      if (!raw) return;
      const draft = JSON.parse(raw) as Partial<AmendmentDraft> | null;
      if (!draft || !Array.isArray(draft.claimItems) || draft.claimItems.length === 0
          || !draft.claimItems.every((item) => item && typeof item.title === "string" && isClaimNature(item.nature)
            && (item.priority_claim === null || typeof item.priority_claim === "string")
            && (item.collateral_tag === undefined || typeof item.collateral_tag === "string")
            && (item.note === null || typeof item.note === "string"))
          || typeof draft.interestStart !== "string" || typeof draft.interestEnd !== "string"
          || typeof draft.statement !== "string" || typeof draft.rateSegmentsJson !== "string"
          || typeof draft.savedAt !== "string") return;
      items = draft.claimItems.map(itemForm);
      interestStart = draft.interestStart;
      interestEnd = draft.interestEnd;
      statement = draft.statement;
      rateAnnual = draft.rateAnnual;
      rateSegmentsJson = draft.rateSegmentsJson;
      feedback = `已恢复本标签页草稿 · ${formatClaimPortalTime(draft.savedAt)}`;
    } catch {
      // 草稿读取失败时仍可继续编辑已提交的明细。
    }
  }

  function cancelEdit() {
    fillForm(submission);
    editing = false;
    error = null;
    feedback = null;
  }
</script>

{#snippet attachmentOptions()}
  {#each Object.entries(CLAIM_ATTACHMENT_LABELS) as [type, label] (type)}
    <option value={type}>{label}</option>
  {/each}
{/snippet}

{#snippet attachmentPicker(type: ClaimAttachmentType, reply = false)}
  <label class="file-picker">
    <span class="secondary">{reply ? "选择并上传补正附件" : "选择并上传附件"}</span>
    <span class="hint">{reply ? "上传后自动关联到本次回复。" : "选中文件后自动上传。"}</span>
    <input
      class="sr-only"
      type="file"
      accept={attachmentAccept}
      disabled={busy || supplementBusy || writeBlocked || attachmentsLocked || (reply && replyAttachments.length >= 20)}
      onchange={(event) => {
        const input = event.currentTarget;
        void uploadAttachment(input.files?.[0], type, reply);
        input.value = "";
      }}
    />
  </label>
{/snippet}

<svelte:head>
  <title>{caseName ? `${caseName} - ` : ""}债权申报 - 吉吉</title>
</svelte:head>

<main class="portal" lang="zh-CN">
  <header class="hero">
    <h1>{caseName || "债权申报"}</h1>
    {#if caseName}<p>债权申报、审查进度与全案《债权表》</p>{/if}
  </header>

  {#if phase === "form" && sessionExpired}
    <section class="warning" role="alert" lang={localeTag(currentLocale.current)}>
      <strong>{sessionText.expired}</strong>
      <button type="button" class="secondary" disabled={busy || supplementBusy} onclick={recheckSession}>{sessionText.recheck}</button>
    </section>
  {/if}

  {#if announcement}
    <section class="case-banner" aria-label="案件公告">
      <div class="case-heading">
        <Megaphone size={18} aria-hidden="true" />
        <div>
          <h2>{announcement.title}</h2>
        </div>
      </div>
      <dl class="case-details">
        <div><dt>债务人</dt><dd>{announcement.debtor_name}</dd></div>
        {#if effectiveFilingDeadline}
          <div><dt>申报截止日期（北京时间）</dt><dd><time datetime={effectiveFilingDeadline}>{effectiveFilingDeadline}</time></dd></div>
        {/if}
        {#if announcement.contact_info}
          <div><dt>管理人联系方式</dt><dd>{announcement.contact_info}</dd></div>
        {/if}
      </dl>
      <a href={announcement.path} target="_blank" rel="noopener noreferrer">
        查看完整公告 <ExternalLink size={14} aria-hidden="true" />
      </a>
    </section>
  {:else if effectiveFilingDeadline}
    <p class="hint">申报截止日期（北京时间） <time datetime={effectiveFilingDeadline}>{effectiveFilingDeadline}</time></p>
  {/if}

  {#if phase === "open"}
    {#if inactiveStatus}
      <section class="warning" role="alert" lang={inactiveStatus.tokenStatus === "revoked" ? localeTag(currentLocale.current) : "zh-CN"}>
        <strong>{inactiveStatus.tokenStatus === "revoked" ? sessionText.revoked : inactiveStatus.message}</strong>
      </section>
    {:else if checkingStatus || (sessionToken && busy)}
      <p role="status">正在读取申报链接状态…</p>
    {:else if restoreFailed}
      <section class="warning" role="alert" lang={localeTag(currentLocale.current)}>
        <strong>{sessionText.recoveryFailed}</strong>
        <button type="button" class="secondary" onclick={() => void restoreSession()}>{sessionText.retry}</button>
      </section>
    {:else}
    <section class="card" aria-label="核验身份">
      {#if sessionRejected}
        <p role="alert" lang={localeTag(currentLocale.current)}>{sessionText.expired}</p>
      {/if}
      {#if rechecking && (!submitted || editing)}
        <p class="hint">已录入的未提交草稿仍保留在当前页面，重新核验后可继续填写。</p>
      {/if}
      <label>
        姓名 / 名称
        <input bind:value={name} placeholder="请输入债权人全称或姓名" autocomplete="name" disabled={busy} />
      </label>
      <label>
        唯一识别码
        <input bind:value={identityCode} placeholder="请输入统一社会信用代码或身份证号码" autocomplete="off" disabled={busy} />
      </label>
      <p class="hint">请填齐债权人姓名或名称及识别码，然后点击「进入申报」。</p>
      <PublicTurnstile action={PUBLIC_ACTION.claims} bind:token={turnstileToken} bind:reset={resetTurnstile} />
      <button type="button" class="primary" disabled={busy || (challengeRequired && !turnstileToken) || !name.trim() || !identityCode.trim()} onclick={() => void openSession()}>
        {busy ? "校验中…" : "进入申报"}
      </button>
    </section>
    {/if}
  {:else}
    {#if !sessionExpired}
      <p class="ok" role="status">
        身份已核验{#if sessionExpiresAt}，本次会话有效至 <time datetime={sessionExpiresAt}>{formatClaimPortalTime(sessionExpiresAt)}</time>（北京时间）{/if}。
      </p>
    {/if}
    {#if progress.stage || submitted || progress.events.length > 0}
      <section class="card" aria-label="申报进度">
        <h2>申报进度{progress.stage ? `：${CLAIM_PROGRESS_LABELS[progress.stage]}` : ""}</h2>
        {#if submission?.submittedAt || submission?.updatedAt || progress.events.length > 0}
          <p class="hint">以下时间均为北京时间（UTC+8）。</p>
        {/if}
        {#if submission?.submittedAt || submission?.updatedAt}
          <dl class="progress-times">
            {#if submission.submittedAt}
              <div><dt>首次提交时间</dt><dd><time datetime={submission.submittedAt}>{formatClaimPortalTime(submission.submittedAt)}</time></dd></div>
            {/if}
            {#if submission.updatedAt}
              <div><dt>最近更新时间</dt><dd><time datetime={submission.updatedAt}>{formatClaimPortalTime(submission.updatedAt)}</time></dd></div>
            {/if}
          </dl>
        {/if}
        {#if progress.events.length > 0}
          <ol class="thread">
            {#each progress.events as event}
              <li>{CLAIM_PROGRESS_EVENT_LABELS[event.stage]} · {event.actor} · <time datetime={event.createdAt}>{formatClaimPortalTime(event.createdAt)}</time></li>
            {/each}
          </ol>
        {/if}
      </section>
    {/if}
    {#if decisions.length > 0}
      <section class="card" aria-label="已发布审查结论">
        <h2>审查结论</h2>
        {#each decisions as decision, index (decision.version)}
          <details open={index === 0}>
            <summary>第 {decision.version} 版{index === 0 ? "（最新）" : ""} · {formatClaimPortalTime(decision.publishedAt)}</summary>
            <dl>
              <dt>确认本金</dt><dd>{decision.confirmedPrincipal.toFixed(2)}</dd>
              <dt>确认利息</dt><dd>{decision.confirmedInterest.toFixed(2)}</dd>
              <dt>确认违约金</dt><dd>{decision.confirmedPenalty.toFixed(2)}</dd>
              <dt>未确认金额</dt><dd>{decision.unconfirmedAmount.toFixed(2)}</dd>
              <dt>理由</dt><dd>{decision.reason}</dd>
            </dl>
            {#if decision.itemDecisions?.length}
              <ul class="thread">
                {#each decision.itemDecisions as item (item.item_index)}
                  <li>
                    <strong>{item.title || `第 ${item.item_index + 1} 笔`} · {CLAIM_NATURE_LABELS[item.nature]}</strong>
                    {#if item.collateral_tag}<div>担保物：{item.collateral_tag}</div>{/if}
                    <div>确认本金 {item.confirmed_principal.toFixed(2)} 元 · 利息 {item.confirmed_interest.toFixed(2)} 元 · 违约金 {item.confirmed_penalty.toFixed(2)} 元</div>
                    <div>不予确认 {item.unconfirmed_amount.toFixed(2)} 元</div>
                  </li>
                {/each}
              </ul>
            {/if}
          </details>
        {/each}
      </section>
    {/if}
    {#if challengeRequired && !sessionExpired}
      <section class="card" aria-label="提交前安全验证">
        {#if writeBlocked}
          <p class="hint">请完成安全验证后提交申报、异议或收款账户。</p>
        {:else}
          <p class="ok">安全验证已通过。</p>
        {/if}
        <PublicTurnstile action={PUBLIC_ACTION.claimsWrite} bind:token={writeToken} bind:reset={resetWrite} />
      </section>
    {/if}
    <ClaimsPortalCasePanel {fetchPortal} ownSubmissionId={submission?.id ?? null}
      stage={progress.stage} {submitted} {objections} {transfers} {payoutAccount} {writeBlocked} {writeToken} {readError}
      {resetWrite} onobjection={async () => { await loadSubmission(); }} onpayout={(account) => { payoutAccount = account; }} />

    <section class="card" aria-label="申报表单">
      {#if submission?.isLateSupplement}
        <p>逾期补充申报（第 56 条） · 审查费状态：{SUPPLEMENT_FEE_STATUS_LABELS[submission.supplementFeeStatus ?? "unpaid"]}</p>
        {#if submission.supplementFeeNote}<p class="hint">{submission.supplementFeeNote}</p>{/if}
      {/if}
      {#if submitted}
        <p class="ok">{amendable ? "申报已提交。管理人确认前，你可以修改申报明细或补传附件。"
          : attachmentsLocked ? "申报已确认。你可以下载申报回执和往来记录。" : "管理人已发布逐笔结论。如需更正，请在债权表中提出异议。"}</p>
        {#if receiptNo}<p class="receipt-number">申报回执编号 <code>{receiptNo}</code></p>{/if}
        <div class="actions submission-actions">
          <button type="button" class="secondary" disabled={sessionExpired || busy} onclick={() => void downloadReceipt()}>
            下载申报回执与往来记录（PDF）
          </button>
          {#if amendable && !editing}
            <button type="button" class="secondary" disabled={sessionExpired || busy || supplementBusy} onclick={startEdit}>
              追加/修改申报明细
            </button>
          {/if}
        </div>
      {/if}
      <fieldset class="claim-fields" disabled={formLocked}>
        <legend>申报明细</legend>
        {#each items as item, index (item.key)}
          <fieldset class="claim-item">
            <legend>第 {index + 1} 笔债权</legend>
            <div class="row">
              <label>
                债权名称（合同或事由）
                <input bind:value={item.title} maxlength="512" required />
              </label>
              <label>
                债权性质
                <select bind:value={item.nature}>
                  {#each Object.entries(CLAIM_NATURE_LABELS) as [nature, label] (nature)}
                    <option value={nature}>{label}</option>
                  {/each}
                </select>
              </label>
            </div>
            <div class="row amounts">
              <label>
                本金（元，纯利息或违约金项可填 0 或留空）
                <input type="number" min="0" step="0.01" bind:value={item.principal} />
              </label>
              <label>
                固定利息（元，选填）
                <input type="number" min="0" step="0.01" bind:value={item.fixed_interest} />
              </label>
              <label>
                违约金/费用（元，选填）
                <input type="number" min="0" step="0.01" bind:value={item.penalty} />
              </label>
            </div>
            <details class="item-interest" open={!!(item.interest_start || item.interest_end || item.annual_rate !== undefined || item.rate_segments?.length)}>
              <summary>逐笔计息（选填）</summary>
              <p class="hint">留空时沿用申报表的计息设置。止息日以法院裁定受理日为上限。</p>
              <div class="row amounts">
                <label>起息日（选填）<input type="date" bind:value={item.interest_start} /></label>
                <label>止息日（留空按受理日封顶）<input type="date" bind:value={item.interest_end} /></label>
                <label>年利率（小数如 0.05，选填）<input type="number" min="0" step="any" bind:value={item.annual_rate} /></label>
              </div>
              {#if item.rate_segments?.length}<p class="hint">本笔已登记 {item.rate_segments.length} 段利率，按分段利率重算。</p>{/if}
            </details>
            {#if item.nature === "secured" || item.nature === "construction_priority" || item.collateral_tag.trim()}
              <label>担保物标签（选填）<input maxlength="256" bind:value={item.collateral_tag} /></label>
            {/if}
            <label>
              担保或优先权主张（选填）
              <textarea rows="2" maxlength="4096" bind:value={item.priority_claim}></textarea>
            </label>
            <label>
              备注或计算依据（选填）
              <textarea rows="2" maxlength="4096" bind:value={item.note}></textarea>
            </label>
            {#if (!submitted || editing) && items.length > 1}
              <button type="button" class="secondary remove-item" onclick={() => { items = items.filter((row) => row.key !== item.key); }}>
                移除第 {index + 1} 笔
              </button>
            {/if}
          </fieldset>
        {/each}
        {#if !submitted || editing}
          <button type="button" class="secondary add-item" onclick={() => { items = [...items, itemForm()]; }}>+ 添加一笔债权</button>
        {/if}
        <dl class="row amounts totals">
          <div><dt>总申报本金</dt><dd>¥{(totals.principal ?? 0).toFixed(2)}</dd></div>
          <div><dt>固定利息合计</dt><dd>¥{(totals.fixed_interest ?? 0).toFixed(2)}</dd></div>
          <div><dt>违约金/费用合计</dt><dd>¥{(totals.penalty ?? 0).toFixed(2)}</dd></div>
        </dl>
        <div class="interest-fields">
          <h2>按年利率计息（选填）</h2>
          <p class="hint">需要按总本金另行测算单利时，请一并填写年利率和起止日期。</p>
          <div class="row amounts">
            <label>
              年利率（例如 5% 填 0.05）
              <input type="number" min="0" step="any" bind:value={rateAnnual} />
            </label>
            <label>
              计息起始日
              <input type="date" bind:value={interestStart} />
            </label>
            <label>
              计息终止日（不含）
              <input type="date" bind:value={interestEnd} />
              <small>留空默认按法院裁定受理日依法止息（以受理日为准）</small>
            </label>
          </div>
          <details open={Boolean(rateSegmentsJson)}>
            <summary>分段利率（选填）</summary>
            <label>
              请按示例填写各段利率和起止日期（如 2024-01-01）
              <textarea rows="3" bind:value={rateSegmentsJson} placeholder={SEGMENTS_PLACEHOLDER}></textarea>
            </label>
          </details>
        </div>
        <label>
          申报说明（选填）
          <textarea rows="3" maxlength="8192" bind:value={statement}></textarea>
        </label>
      </fieldset>

      <div class="attachments">
        <h2>附件</h2>
        <ul>
          {#each attachments as item (item.id)}
            <li>{CLAIM_ATTACHMENT_LABELS[item.attachmentType ?? "other"]} · {item.fileName ?? "未命名附件"}</li>
          {:else}
            <li class="muted">尚未登记附件</li>
          {/each}
        </ul>
        {#if !attachmentsLocked}
          <p class="hint">{#if !submitted}提交申报前请至少上传一份附件。{/if}{attachmentFormatHint}</p>
          <div class="row">
            <label>
              附件分类
              <select bind:value={attachmentType} disabled={busy || supplementBusy}>
                {@render attachmentOptions()}
              </select>
            </label>
            {@render attachmentPicker(attachmentType)}
          </div>
        {/if}
      </div>

      {#if !submitted || (amendable && editing)}
        {#if lateNoticeRequired}
          <section class="warning" aria-labelledby="late-supplement-notice">
            <h2 id="late-supplement-notice">《企业破产法》第 56 条逾期补充申报事前告知</h2>
            <p>申报截止日（北京时间）为 <time datetime={effectiveFilingDeadline ?? undefined}>{effectiveFilingDeadline}</time>。</p>
            <p>逾期债权可在破产财产最后一次分配前补充申报。已经完成的分配不会补发，补充申报债权的审查和确认费用由补充申报的债权人承担。</p>
            {#if activeStatus?.supplementFeeStandard}<p>审查费标准：{activeStatus.supplementFeeStandard}</p>{/if}
            <label class="reply-attachment">
              <input type="checkbox" required bind:checked={lateSupplementAcknowledged} disabled={formLocked} />
              我已知悉本次申报属第 56 条逾期补充申报及审查费用承担规则
            </label>
          </section>
        {/if}
        <div class="actions">
          {#if editing}
            <button type="button" class="secondary" disabled={busy || supplementBusy} onclick={cancelEdit}>取消修改</button>
          {/if}
          <button type="button" class="secondary" disabled={formLocked} onclick={() => void saveDraft()}>保存草稿</button>
          <button type="button" class="primary" disabled={formLocked || writeBlocked || (lateNoticeRequired && !lateSupplementAcknowledged)} onclick={() => void submitClaim()}>
            {editing ? "重新提交申报" : "正式提交申报"}
          </button>
        </div>
      {/if}
      {#if feedback}<p class="ok" role="status">{feedback}</p>{/if}

      {#if supplements.length > 0 || submitted}
        <div class="supplements">
          <h2>管理人补充要求</h2>
          {#if supplements.length === 0}
            <p class="muted">暂无补充要求。</p>
          {:else}
            <ul class="thread">
              {#each supplements as msg}
                <li class={msg.direction === "manager_request" ? "from-manager" : "from-creditor"}>
                  <div class="meta">
                    {msg.direction === "manager_request" ? "管理人要求" : "本人回复"}
                    · {formatClaimPortalTime(msg.createdAt)}
                  </div>
                  <div class="msg">{msg.body}</div>
                  {#if msg.dueAt}
                    <p class="hint">补正截止：<time datetime={msg.dueAt}>{formatClaimPortalTime(msg.dueAt)}</time></p>
                  {/if}
                  {#if msg.attachmentIds?.length}
                    <p class="hint">关联附件：{msg.attachmentIds.map((id) => attachmentNames.get(id) ?? id).join("、")}</p>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          {#if managerRequests.length > 0 && !attachmentsLocked}
            <label>
              回复哪条补正要求
              <select bind:value={requestId} disabled={busy || supplementBusy}>
                {#each managerRequests as request}
                  <option value={request.id}>{formatClaimPortalTime(request.createdAt)} · {request.body?.slice(0, 40)}</option>
                {/each}
              </select>
            </label>
            <label>
              回复补充要求
              <textarea rows="3" maxlength="4000" bind:value={supplementReply} disabled={supplementBusy}></textarea>
            </label>
            <div class="row">
              <label>
                补正附件分类
                <select bind:value={replyAttachmentType} disabled={busy || supplementBusy}>
                  {@render attachmentOptions()}
                </select>
              </label>
              {@render attachmentPicker(replyAttachmentType, true)}
            </div>
            {#each attachments as item}
              {#if item.id}
                <label class="reply-attachment">
                  <input type="checkbox" value={item.id} bind:group={replyAttachments}
                    disabled={busy || supplementBusy || (replyAttachments.length >= 20 && !replyAttachments.includes(item.id))} />
                  {CLAIM_ATTACHMENT_LABELS[item.attachmentType ?? "other"]} · {item.fileName ?? "未命名附件"}
                </label>
              {/if}
            {/each}
            <button type="button" class="secondary" disabled={busy || supplementBusy || writeBlocked || !requestId || supplementReply.trim().length === 0} onclick={() => void sendSupplementReply()}>
              {supplementBusy ? "发送中…" : "发送回复"}
            </button>
          {/if}
        </div>
      {/if}

    </section>
  {/if}

  {#if error && !restoreFailed}
    <div class="error" role="alert" lang={error === $errorCatalog.messages.codes["public-rate-limited"] ? localeTag($errorCatalog.language) : "zh-CN"}>{error}</div>
  {/if}
</main>

<style>
  /* 外部债权人门户：与名册会议页同一套 token（暖白纸张 + 主色绿），不另起配色。 */
  .portal {
    display: grid;
    gap: 16px;
    max-width: 760px;
    margin: 0 auto;
    padding: 40px 20px 72px;
    color: var(--text-1);
  }
  .hero h1 {
    margin: 0 0 6px;
    font-size: var(--fs-2xl);
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .hero h1::before {
    content: "吉吉 · 债权申报门户";
    display: block;
    margin-bottom: 4px;
    color: var(--primary);
    font-size: var(--fs-xs);
    font-weight: 650;
    letter-spacing: 0.06em;
  }
  .hero p {
    margin: 0;
    color: var(--text-2);
    font-size: var(--fs-md);
  }
  .case-banner {
    display: grid;
    gap: 13px;
    padding: 16px 20px;
    border: 1px solid color-mix(in srgb, var(--info) 22%, transparent);
    border-left: 4px solid var(--info);
    border-radius: var(--radius-card);
    background: var(--info-bg);
    color: var(--text-1);
    overflow-wrap: anywhere;
  }
  .case-heading { display: flex; align-items: flex-start; gap: 10px; }
  .case-heading :global(svg) { flex: none; margin-top: 3px; color: var(--info); }
  .case-heading h2 { margin: 0; font-size: var(--fs-lg); font-weight: 700; }
  .case-details {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
    gap: 9px 16px;
  }
  .case-details dt { color: var(--text-3); font-size: var(--fs-xs); }
  .case-details dd { margin: 2px 0 0; font-weight: 600; white-space: pre-wrap; }
  .case-banner a {
    justify-self: start;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--info);
    font-weight: 650;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
    padding: 22px 24px;
    border-radius: var(--radius-card);
    background: var(--surface-2);
    border: 1px solid var(--border);
    box-shadow: var(--shadow-xs);
  }
  .card > h2 {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 650;
  }
  .warning {
    display: grid;
    gap: 10px;
    padding: 14px 18px;
    border: 1px solid var(--warning);
    border-left-width: 4px;
    border-radius: var(--radius-control);
    background: var(--surface);
    overflow-wrap: anywhere;
  }
  .warning p, .warning h2 { margin: 0; }
  .warning h2 { font-size: var(--fs-lg); }
  .warning button { justify-self: start; }
  .item-interest summary { cursor: pointer; font-weight: 600; }
  label {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
    color: var(--text-1);
    font-size: var(--fs-sm);
    font-weight: 600;
  }
  input, textarea, select {
    min-width: 0;
    max-width: 100%;
    min-height: 40px;
    padding: 8px 12px;
    border-radius: var(--radius-control);
    border: 1px solid var(--border-dark);
    background: var(--surface-2);
    color: var(--text-1);
    font: inherit;
    font-size: var(--fs-md);
    font-weight: 400;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  input[type="checkbox"] {
    width: 16px;
    min-height: 16px;
    height: 16px;
    padding: 0;
  }
  input:focus-visible, textarea:focus-visible, select:focus-visible {
    outline: none;
    border-color: var(--primary);
    box-shadow: var(--focus-ring);
  }
  input:disabled, textarea:disabled, select:disabled {
    background: var(--soft);
    color: var(--text-2);
    cursor: not-allowed;
  }
  textarea { resize: vertical; line-height: 1.6; }
  .file-picker { align-content: center; justify-items: start; }
  .file-picker .secondary { display: inline-flex; align-items: center; min-height: 40px; padding: 0 16px; border-radius: var(--radius-control); cursor: pointer; }
  .file-picker:focus-within .secondary { box-shadow: var(--focus-ring); border-color: var(--primary); }
  .file-picker:has(input:disabled) { opacity: 0.6; }
  .file-picker:has(input:disabled) .secondary { cursor: default; }
  .row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
  }
  .row.amounts {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .claim-fields, .claim-item, .interest-fields, .supplements {
    min-width: 0;
    display: grid;
    gap: 12px;
  }
  .claim-fields {
    margin: 0;
    padding: 0;
    border: 0;
  }
  .claim-fields > legend {
    margin-bottom: 6px;
    font-size: var(--fs-lg);
    font-weight: 650;
  }
  .claim-item {
    margin: 0;
    padding: 14px 16px;
    border-radius: var(--radius-control);
    border: 1px solid var(--border);
    background: var(--surface);
  }
  .claim-item > legend {
    padding-inline: 6px;
    color: var(--text-1);
    font-size: var(--fs-sm);
    font-weight: 650;
  }
  .totals {
    margin: 0;
    padding: 12px 14px;
    border-radius: var(--radius-control);
    background: var(--primary-light);
  }
  .totals dt {
    color: var(--text-2);
    font-size: var(--fs-sm);
  }
  .totals dd {
    margin: 4px 0 0;
    color: var(--primary-hover);
    font-size: var(--fs-lg);
    font-variant-numeric: tabular-nums;
    font-weight: 700;
    overflow-wrap: anywhere;
  }
  .progress-times {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 24px;
    margin: 0;
  }
  .progress-times dt { color: var(--text-3); font-size: var(--fs-sm); }
  .progress-times dd { margin: 4px 0 0; font-weight: 650; }
  .interest-fields h2, .interest-fields p {
    margin: 0;
  }
  .interest-fields h2, .supplements h2, .attachments h2 {
    font-size: var(--fs-lg);
    font-weight: 650;
  }
  .supplements h2 {
    margin: 0 0 8px;
  }
  .supplements, .attachments {
    grid-template-columns: minmax(0, 1fr);
    max-width: 100%;
    padding-top: 16px;
    border-top: 1px solid var(--border);
  }
  .attachments { display: grid; gap: 10px; }
  .reply-attachment {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .remove-item {
    justify-self: end;
  }
  .add-item {
    justify-self: start;
  }
  .thread {
    list-style: none;
    margin: 0 0 12px;
    padding: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .thread li {
    min-width: 0;
    border-radius: var(--radius-control);
    padding: 10px 12px;
    font-size: var(--fs-md);
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .thread .from-manager {
    background: var(--info-bg);
    border-left: 3px solid var(--info);
  }
  .thread .from-creditor {
    background: var(--success-bg);
    border-left: 3px solid var(--success);
  }
  .thread .meta {
    color: var(--text-2);
    font-size: var(--fs-xs);
    font-weight: 600;
    margin-bottom: 4px;
  }
  .thread .msg {
    white-space: pre-wrap;
  }
  .attachments h2 {
    margin: 0;
  }
  .attachments li {
    overflow-wrap: anywhere;
  }
  .hint, .muted {
    color: var(--text-3);
    font-size: var(--fs-sm);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    justify-content: flex-end;
  }
  .receipt-number { margin: 0; overflow-wrap: anywhere; }
  .submission-actions {
    align-items: center;
    justify-content: space-between;
    padding-top: 16px;
    border-top: 1px solid var(--border);
  }
  button {
    display: inline-flex;
    min-height: 40px;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 1px solid transparent;
    border-radius: var(--radius-control);
    padding: 0 18px;
    font: inherit;
    font-size: var(--fs-md);
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }
  button:focus-visible {
    outline: none;
    box-shadow: var(--focus-ring);
  }
  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .primary {
    background: var(--primary);
    color: var(--primary-foreground);
    box-shadow: var(--shadow-xs);
  }
  .primary:hover:not(:disabled) {
    background: var(--primary-hover);
  }
  .secondary {
    border-color: var(--border-dark);
    background: var(--surface-2);
    color: var(--text-1);
  }
  .secondary:hover:not(:disabled) {
    background: var(--surface);
  }
  .error {
    padding: 12px 14px;
    border: 1px solid color-mix(in srgb, var(--error) 25%, transparent);
    border-radius: var(--radius-control);
    background: var(--error-bg);
    color: var(--error);
  }
  .ok {
    margin: 0;
    padding: 10px 12px;
    border: 1px solid color-mix(in srgb, var(--success) 25%, transparent);
    border-radius: var(--radius-control);
    background: var(--success-bg);
    color: var(--success);
    font-weight: 600;
  }
  @media (max-width: 640px) {
    .portal { padding: 24px 12px 56px; }
    .card { padding: 18px 14px; }
    .row, .row.amounts { grid-template-columns: minmax(0, 1fr); }
    .actions { flex-direction: column-reverse; align-items: stretch; }
  }
</style>
