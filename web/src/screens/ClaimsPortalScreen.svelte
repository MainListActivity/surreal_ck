<script lang="ts">
  import { bankruptcyCalendarDate } from "@surreal-ck/shared/bankruptcy-deadlines";
  import { WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
  import { paperTime } from "../lib/paper-time";
  import { getWebRuntimeConfig } from "../runtime-config";
  import { checkQuotaResponse } from "../lib/quota/rejection";
  import WorkspaceLanguagePicker from "../components/WorkspaceLanguagePicker.svelte";
  import { caseMoney } from "../lib/i18n/case-money";
  import { claimLabels, claimProgressActorKey } from "../lib/i18n/claim-labels";
  import { claimsPortalErrorText, inactiveLinkText, type ClaimsPortalHttpError } from "../lib/i18n/claims-portal-errors";
  import { claimsPortalLocale, resolveClaimsPortalLocale } from "../lib/i18n/claims-portal-locale";
  import { claimsPortalCatalog } from "../lib/i18n/claims-portal";
  import { onMount, untrack } from "svelte";
  import { ExternalLink, Megaphone } from "@lucide/svelte";
  import type { CreditorAnnouncementSummary } from "@surreal-ck/shared/creditor-announcements";
  import ClaimsPortalCasePanel from "../components/ClaimsPortalCasePanel.svelte";
  import { requestRefresh, warnUnconfirmedDraftPreservation, watchRuntimeRelease } from "../lib/runtime-update";
  import { publicTurnstileZh } from "../lib/i18n/public-turnstile.zh";
  import { publicTurnstileEn } from "../lib/i18n/public-turnstile.en";
  import PublicTurnstile from "../components/PublicTurnstile.svelte";
  import { isPrivateClaimsTurnstileSiteKey, PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
  import {
    MAX_CLAIM_ATTACHMENT_BYTES,
    canAmendClaim,
    claimReceiptNo,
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
  import { buildPortalInterestDraft, hasCompleteClaimRateSegment } from "../lib/claims-portal-interest";
  import { claimUploadKey, confirmedClaimAttachment } from "../lib/claims-attachment-upload";
  import {
    claimsPortalDraftNamespace,
    claimsPortalFormSnapshot,
    clearClaimsPortalDraft,
    isUploadRestartError,
    loadClaimsPortalDraft,
    saveClaimsPortalDraft,
    type ClaimsPortalDraftPayload,
  } from "../lib/claims-portal-draft";
  import { claimsPortalTabSession } from "../lib/claims-portal-session";
  import { creditorApiUrl, fetchPublicAnnouncementSummary } from "../lib/creditor-announcements-api";
  import { downloadFile } from "../lib/download-file";
  import { localeTag, type Locale } from "../lib/i18n/locale";

  claimsPortalLocale.set(resolveClaimsPortalLocale(location.search, navigator.languages, document.cookie));
  const portalCopy = $derived($claimsPortalCatalog.messages);
  const language = $derived($claimsPortalCatalog.language);
  const labels = $derived(claimLabels[language]);
  const refreshCopy = $derived(language === "en" ? publicTurnstileEn : publicTurnstileZh);
  const verificationCopy = $derived({
    retry: portalCopy.turnstileRetry,
    unavailable: portalCopy.turnstileUnavailable,
    error: language === "en" ? portalCopy.turnstileError : undefined,
  });

  $effect(() => {
    const previous = document.documentElement.lang;
    document.documentElement.lang = localeTag(language);
    return () => { document.documentElement.lang = previous; };
  });

  function changeLanguage(next: Locale) {
    const url = new URL(location.href);
    url.searchParams.set("lang", next);
    history.replaceState(history.state, "", url);
    claimsPortalLocale.set(next);
  }
  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  let writeToken = $state("");
  let resetWrite = $state<() => void>(() => {});
  const runtimeConfig = getWebRuntimeConfig();
  const privatePortal = runtimeConfig?.mode === "self-hosted";
  const challengeRequired = privatePortal || import.meta.env.PROD || !!runtimeConfig?.turnstileSiteKey;

  let { slug, token, initialIdentity }: { slug: string; token: string; initialIdentity?: { name: string; code: string } } = $props();

  let announcement = $state<CreditorAnnouncementSummary | null>(null);
  let workspaceName = $state("");
  let caseRecordName = $state<string | null>(null);
  let status = $state<ClaimPortalTokenStatus>();
  let checkingStatus = $state(true);
  let retryingDeadline = $state(false);

  async function retryDeadline() {
    retryingDeadline = true;
    try {
      await refreshStatus();
    } finally {
      retryingDeadline = false;
    }
  }
  const earlyEntry = untrack(() => !claimsPortalTabSession(slug, token).read());
  const activeStatus = $derived(status?.tokenStatus === "active" ? status : undefined);
  const challengeSiteKey = $derived.by(() => {
    if (!privatePortal) return undefined;
    const key = activeStatus?.privateTurnstileSiteKey;
    return isPrivateClaimsTurnstileSiteKey(key) ? key : null;
  });
  const money = $derived(caseMoney(language, activeStatus?.currencyCode));
  const inactiveStatus = $derived(status && status.tokenStatus !== "active" ? status : undefined);
  const caseName = $derived(activeStatus?.caseName || caseRecordName || announcement?.case_name || workspaceName);
  const initialAnnouncement = new AbortController();
  const pageRequest = new AbortController();
  let releaseAvailable = $state(false);
  let releaseRefreshing = $state(false);
  onMount(() => {
    let stopRelease: (() => void) | undefined;
    void fetchPublicAnnouncementSummary(slug, initialAnnouncement.signal).then((summary) => {
      if (!initialAnnouncement.signal.aborted) announcement = summary;
    }).catch(() => undefined);
    void refreshStatus().then(async () => {
      if (pageRequest.signal.aborted || inactiveStatus) return;
      sessionToken = tabSession.read();
      if (sessionToken) await restoreSession();
    }).finally(() => {
      if (pageRequest.signal.aborted) return;
      checkingStatus = false;
      // Do not compete with the lightweight entry or normal status/session
      // recovery for first-screen network requests.
      stopRelease = watchRuntimeRelease(import.meta.env.SCK_RELEASE_SHA || undefined, () => {
        if (!pageRequest.signal.aborted) releaseAvailable = true;
      });
    });
    const updateLanguage = () => claimsPortalLocale.set(resolveClaimsPortalLocale(location.search, navigator.languages, document.cookie));
    window.addEventListener("popstate", updateLanguage);
    const clock = setInterval(() => { now = Date.now(); }, 15_000);
    return () => {
      stopRelease?.();
      initialAnnouncement.abort();
      pageRequest.abort();
      clearInterval(clock);
      window.removeEventListener("popstate", updateLanguage);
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

  let phase = $state<"open" | "form">("open");
  const tabSession = $derived(claimsPortalTabSession(slug, token));
  let draftNamespace = $state<string | null>(null);
  let draftNamespacePair = "";
  let draftNamespacePromise: Promise<string | null> | null = null;
  let savedSnapshot = $state<string | null>(null);
  let sessionToken = $state<string | null>(null);
  let sessionRejected = $state(false);
  let restoreFailed = $state(false);
  let sessionExpiresAt = $state("");
  let now = $state(Date.now());
  let rechecking = $state(false);
  let lateSupplementAcknowledged = $state(false);
  const sessionExpired = $derived(sessionRejected || now >= Date.parse(sessionExpiresAt));
  $effect(() => {
    if (phase === "form" && sessionExpired && sessionToken) {
      pending = [];
      forgetSession();
    }
  });
  const filingZone = $derived(activeStatus?.filingTimeZone ?? "Asia/Shanghai");
  const effectiveFilingDeadline = $derived(activeStatus?.effectiveFilingDeadline ?? null);
  const effectiveIsPastFilingDeadline = $derived(!!effectiveFilingDeadline && (activeStatus?.isPastFilingDeadline === true
    || (bankruptcyCalendarDate(new Date(now), filingZone) ?? "") > effectiveFilingDeadline));
  let busy = $state(false);
  let submissionUnconfirmed = $state(false);
  type LocalError = "networkError" | "interestInvalid" | "filingMissing" | "tabSaveFailed" | "tooLarge" | "uploadInterrupted";
  let error = $state<ClaimsPortalHttpError | LocalError | null>(null);
  let validationDetail = $state<string>();
  const errorText = $derived(!error ? null : typeof error === "string"
    ? error === "interestInvalid" && language === "zh" ? validationDetail ?? portalCopy[error] : portalCopy[error]
    : claimsPortalErrorText(language, error));
  type FeedbackKind = "savedInTab" | "draftSaved" | "filingUpdated" | "filingSubmitted" | "draftRestored";
  let feedback = $state<{ kind: FeedbackKind; at: string | null | undefined } | null>(null);
  // 静态入口只交接一次，不同步回 props；接管后的输入仍由原表单管理。
  let name = $state(untrack(() => initialIdentity?.name ?? ""));
  let identityCode = $state(untrack(() => initialIdentity?.code ?? ""));
  let nextItemKey = 0;
  let items = $state<ClaimItemForm[]>([itemForm()]);
  let interestStart = $state("");
  let interestEnd = $state("");
  let statement = $state("");
  let rateAnnual = $state<number>();
  let rateSegmentsJson = $state("");
  const SEGMENTS_PLACEHOLDER = '[{"start":"2024-01-01","end":"2024-07-01","annual_rate":0.05},{"start":"2024-07-01","end":"2025-01-01","annual_rate":0.08}]';
  const attachmentAccept = ".pdf,.png,.jpg,.jpeg,.docx,.xlsx,.xls,.csv,.txt,text/plain";
  let submission = $state<ClaimPortalSubmission | null>(null);
  let incompleteAttachmentCount = $state(0);
  type PendingFile = { file: File; type: ClaimAttachmentType; reply: boolean; key?: string };
  let pending = $state<PendingFile[]>([]);
  const uploadUnconfirmed = $derived(pending.length > 0);
  let upload = $state<{ reply: boolean; controller: AbortController; stage: "preparing" | "sending" | "checking"; name: string }>();
  let verificationSection = $state<HTMLElement>();
  let returnPoint = $state<{ element: HTMLElement; reply: boolean }>();

  function reveal(element: HTMLElement | undefined) {
    if (!element?.isConnected) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "center" });
  }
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
  const paperDraft = $derived(Boolean(submission?.paper && !submitted));
  const lateNoticeRequired = $derived(!paperDraft && !submitted && effectiveIsPastFilingDeadline);
  const receiptNo = $derived(claimReceiptNo(submission?.id));
  const attachmentsLocked = $derived(paperDraft || submission?.status === "closed" || (submission?.portalStage ?? progress.stage) === "final");
  const amendable = $derived(canAmendClaim(submission?.status, progress.stage) && !attachmentsLocked && !decisions[0]?.itemDecisions?.length);
  const formLocked = $derived(paperDraft || sessionExpired || busy || supplementBusy || (submitted && (!editing || !amendable)));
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
  const refreshBusy = $derived(busy || supplementBusy || Boolean(upload));
  const currentSnapshot = $derived(claimsPortalFormSnapshot({
    claimItems,
    interestStart,
    interestEnd,
    statement,
    rateAnnual,
    rateSegmentsJson,
    lateSupplementAcknowledged,
    supplementReply,
  }));
  const hasUnsavedChanges = $derived(
    phase === "form" && !inactiveStatus && savedSnapshot !== null && currentSnapshot !== savedSnapshot,
  );

  function ensureDraftNamespace(): Promise<string | null> {
    const pair = JSON.stringify([slug, token]);
    if (draftNamespacePair === pair && draftNamespace) return Promise.resolve(draftNamespace);
    if (draftNamespacePair === pair && draftNamespacePromise) return draftNamespacePromise;
    draftNamespacePair = pair;
    const expectedSlug = slug;
    const expectedToken = token;
    const promise = claimsPortalDraftNamespace(expectedSlug, expectedToken)
      .then((ns) => {
        if (draftNamespacePair === pair) draftNamespace = ns;
        return ns;
      })
      .catch(() => null);
    draftNamespacePromise = promise;
    return promise;
  }

  function currentDraftPayload(savedAt = new Date().toISOString()): ClaimsPortalDraftPayload {
    return {
      claimItems,
      interestStart,
      interestEnd,
      statement,
      rateAnnual,
      rateSegmentsJson,
      lateSupplementAcknowledged,
      editing,
      supplementReply,
      requestId,
      submissionId: submission?.id ?? null,
      savedAt,
    };
  }

  async function refreshVerificationPage(requireDraftPreserved = false) {
    if (refreshBusy) return;
    if (phase === "form" && !inactiveStatus && (hasUnsavedChanges || editing)) {
      let confirmed = false;
      try {
        const ns = await ensureDraftNamespace();
        if (refreshBusy || pageRequest.signal.aborted) return;
        if (ns && ns === draftNamespace && phase === "form" && !inactiveStatus) {
          const payload = currentDraftPayload();
          saveClaimsPortalDraft(ns, slug, payload);
          confirmed = JSON.stringify(loadClaimsPortalDraft(ns)) === JSON.stringify(payload);
        }
      } catch { /* Do not reload automatically when browser storage is unavailable. */ }
      if (refreshBusy || pageRequest.signal.aborted) return;
      if (!confirmed) {
        // The release notice must never discard a draft whose preservation
        // could not be verified. The pre-existing recovery control keeps its
        // separate explicit user-confirmation behavior.
        if (requireDraftPreserved) warnUnconfirmedDraftPreservation();
        else if (window.confirm(refreshCopy.refreshDraftFailed) && !refreshBusy) window.location.reload();
        return;
      }
    }
    requestRefresh();
  }

  async function refreshFromReleaseNotice() {
    if (refreshBusy || releaseRefreshing) return;
    releaseRefreshing = true;
    try { await refreshVerificationPage(true); }
    finally { releaseRefreshing = false; }
  }

  function clearTabDrafts(namespace?: string | null) {
    const targetNs = namespace ?? draftNamespace;
    if (targetNs) {
      clearClaimsPortalDraft(targetNs);
    } else {
      void ensureDraftNamespace().then((resolved) => {
        if (resolved) clearClaimsPortalDraft(resolved);
      });
    }
    if (amendmentDraftKey) {
      try { sessionStorage.removeItem(amendmentDraftKey); } catch { /* 浏览器可能已禁用存储。 */ }
    }
  }

  function applyDraftPayload(draft: ClaimsPortalDraftPayload) {
    items = draft.claimItems.map(itemForm);
    interestStart = draft.interestStart;
    interestEnd = draft.interestEnd;
    statement = draft.statement;
    rateAnnual = draft.rateAnnual;
    rateSegmentsJson = draft.rateSegmentsJson;
    lateSupplementAcknowledged = draft.lateSupplementAcknowledged;
  }

  $effect(() => {
    void ensureDraftNamespace();
  });

  $effect(() => {
    if (phase !== "form" || inactiveStatus || !draftNamespace || savedSnapshot === null) return;
    if (hasUnsavedChanges) {
      saveClaimsPortalDraft(draftNamespace, slug, currentDraftPayload());
    } else if (!editing) {
      clearClaimsPortalDraft(draftNamespace);
    }
  });

  $effect(() => {
    if (!(phase === "form" && !inactiveStatus && (hasUnsavedChanges || refreshBusy))) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  });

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
          title: portalCopy.originalFiling,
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
    }).then(checkQuotaResponse);
  }

  function forgetSession() {
    tabSession.clear();
    sessionToken = null;
  }

  function captureSavedSnapshot() {
    savedSnapshot = claimsPortalFormSnapshot({
      claimItems,
      interestStart,
      interestEnd,
      statement,
      rateAnnual,
      rateSegmentsJson,
      lateSupplementAcknowledged,
      supplementReply,
    });
  }

  function leavePortal() {
    if (refreshBusy) return;
    clearTabDrafts();
    forgetSession();
    submission = null;
    attachments = [];
    incompleteAttachmentCount = 0;
    pending = [];
    supplements = [];
    progress = { stage: null, events: [] };
    decisions = [];
    objections = [];
    transfers = [];
    payoutAccount = null;
    requestId = "";
    replyAttachments = [];
    supplementReply = "";
    lateSupplementAcknowledged = false;
    fillForm(null);
    savedSnapshot = null;
    editing = false;
    rechecking = false;
    sessionRejected = false;
    sessionExpiresAt = "";
    restoreFailed = false;
    name = "";
    identityCode = "";
    turnstileToken = "";
    writeToken = "";
    resetTurnstile();
    resetWrite();
    feedback = null;
    error = null;
    phase = "open";
  }

  function applyTokenStatus(next: ClaimPortalTokenStatus) {
    if (next.tokenStatus !== "active") {
      if (next.tokenStatus !== "paused") clearTabDrafts();
      forgetSession();
      savedSnapshot = null;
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

  async function readError(response: Response): Promise<ClaimsPortalHttpError | null> {
    const statusCode = response.status;
    if (statusCode === 429) return { status: statusCode };
    const body = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
    if (pageRequest.signal.aborted) return null;
    const { code, message } = body?.error ?? {};
    if (code === "workspace-read-only") {
      applyTokenStatus({ ok: true, tokenStatus: "paused", message: portalCopy.linkPaused });
      return null;
    }
    if (code === "claims-session-invalid") {
      forgetSession();
      sessionRejected = true;
      await refreshStatus();
      return null;
    }
    if (code === "claims-late-supplement-acknowledgment-required") {
      lateSupplementAcknowledged = false;
      void refreshStatus();
    }
    if (message && (code === "claims-token-transferred" || code === "claims-token-revoked")) {
      applyTokenStatus({ ok: true, tokenStatus: code === "claims-token-transferred" ? "transferred" : "revoked", message });
      return null;
    }
    return { status: statusCode, code, message };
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
    const ns = await ensureDraftNamespace();
    if (!await loadSubmission() || pageRequest.signal.aborted) return false;
    const isFreshEntry = !rechecking || draftId !== submission?.id || (submitted && !amendable);
    if (isFreshEntry) {
      fillForm(submission);
      editing = false;
      supplementReply = "";
      lateSupplementAcknowledged = false;
    }
    captureSavedSnapshot();
    if (isFreshEntry && ns && !paperDraft) {
      const restored = loadClaimsPortalDraft(ns);
      if (restored && (!restored.submissionId || restored.submissionId === (submission?.id ?? null))) {
        let applied = false;
        if (restored.editing && submitted && amendable) {
          editing = true;
          applyDraftPayload(restored);
          applied = true;
        } else if (!restored.editing && !submitted) {
          applyDraftPayload(restored);
          applied = true;
        }
        if (restored.supplementReply.trim().length > 0 && managerRequests.length > 0) {
          if (managerRequests.some((row) => row.id === restored.requestId)) {
            requestId = restored.requestId;
          }
          supplementReply = restored.supplementReply;
          applied = true;
        }
        if (applied) feedback = { kind: "draftRestored", at: restored.savedAt };
      }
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
      if (typeof body.sessionToken !== "string" || !body.sessionToken) throw new Error("Missing verification session token");
      applyAnnouncementContext(body);
      sessionToken = body.sessionToken;
      tabSession.save(body.sessionToken);
      name = identityCode = "";
      await enterPortal();
    } catch {
      error = "networkError";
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
      incompleteAttachmentCount?: number;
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
    incompleteAttachmentCount = body.incompleteAttachmentCount ?? 0;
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
      const response = await fetchPortal("/submission.pdf", { signal: pageRequest.signal,
        headers: { "X-Display-Time-Zone": Intl.DateTimeFormat().resolvedOptions().timeZone },
      });
      if (!response.ok) {
        error = await readError(response);
        return;
      }
      const filename = portalCopy.receiptFilename + (receiptNo ? `-${receiptNo}` : "") + ".pdf";
      downloadFile(await response.blob(), filename);
    } catch {
      error = "networkError";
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
      validationDetail = parsed.error;
      error = "interestInvalid";
      return null;
    }
    return { claim_items: claimItems, ...totals, ...parsed.fields, statement: statement.trim() || null };
  }

  function hasWriteReceipt(value: ClaimPortalSubmission | null | undefined, submitted: boolean) {
    return !!value?.id && typeof value.updatedAt === "string" && value.updatedAt.length > 0 &&
      (!submission?.id || submission.id === value.id) && (!submitted || !!value.submittedAt);
  }

  function markSubmissionUnconfirmed() {
    submissionUnconfirmed = true;
    error = { status: 503, code: WORKBOOK_WRITE_UNCONFIRMED };
  }

  async function saveDraft() {
    now = Date.now();
    if (formLocked || submissionUnconfirmed) return;
    error = null;
    feedback = null;
    if (editing) {
      if (!amendmentDraftKey) {
        error = "filingMissing";
        return;
      }
      const ns = await ensureDraftNamespace();
      if (!ns) {
        error = "tabSaveFailed";
        return;
      }
      const draft = currentDraftPayload();
      saveClaimsPortalDraft(ns, slug, draft);
      feedback = { kind: "savedInTab", at: draft.savedAt };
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
        if (res.status >= 500 || res.status === 408 || (typeof error === "object" && error?.code === WORKBOOK_WRITE_UNCONFIRMED)) markSubmissionUnconfirmed();
        return;
      }
      const body = await res.json() as { submission: ClaimPortalSubmission; announcement?: CreditorAnnouncementSummary | null };
      if (!hasWriteReceipt(body?.submission, false)) { markSubmissionUnconfirmed(); return; }
      applyAnnouncementContext(body);
      submission = body.submission;
      captureSavedSnapshot();
      clearTabDrafts();
      feedback = { kind: "draftSaved", at: submission.updatedAt };
    } catch {
      markSubmissionUnconfirmed();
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
      captureSavedSnapshot();
      if (!hasUnsavedChanges) clearTabDrafts();
      await loadSubmission();
    } catch {
      error = "networkError";
    } finally {
      resetWrite();
      supplementBusy = false;
    }
  }

  async function uploadAttachment(file: File | undefined, type: ClaimAttachmentType, includeInReply = false) {
    now = Date.now();
    if (!file || busy || supplementBusy || writeBlocked || attachmentsLocked) return;
    if (file.size > MAX_CLAIM_ATTACHMENT_BYTES) {
      error = "tooLarge";
      return;
    }
    busy = true;
    error = null;
    const controller = new AbortController();
    let key: string | undefined;
    const session = sessionToken;
    let confirmed = false;
    upload = { reply: includeInReply, controller, stage: "preparing", name: file.name };
    try {
      key = await claimUploadKey(slug, token, type, file);
      const form = new FormData();
      form.set("attachmentType", type);
      form.set("file", file);
      upload.stage = "sending";
      const res = await fetchPortal("/attachments", {
        method: "POST",
        headers: { "x-turnstile-token": writeToken, "Idempotency-Key": key },
        signal: AbortSignal.any([pageRequest.signal, controller.signal]),
        body: form,
      });
      if (!res.ok) {
        const httpErr = await readError(res);
        error = httpErr && isUploadRestartError(httpErr) ? "uploadInterrupted" : httpErr;
        return;
      }
      const body = await res.json() as { attachment?: ClaimPortalAttachment };
      const id = body.attachment?.id;
      upload.stage = "checking";
      if (!await loadSubmission() || !confirmedClaimAttachment(id, attachments)) {
        error = "uploadInterrupted";
        return;
      }
      confirmed = true;
      if (error === "uploadInterrupted") error = null;
      if (includeInReply && !replyAttachments.includes(id)) replyAttachments = [...replyAttachments, id];
    } catch {
      if (!controller.signal.aborted && !pageRequest.signal.aborted) error = "uploadInterrupted";
    } finally {
      if (session && session === sessionToken && !pageRequest.signal.aborted) {
        pending = pending.filter(item => item.reply !== includeInReply ||
          !(key && item.key === key || item.file === file && item.type === type));
        if (!confirmed) pending.push({ file, type, reply: includeInReply, key });
      }
      upload = undefined;
      resetWrite();
      busy = false;
    }
  }

  async function submitClaim() {
    now = Date.now();
    if (formLocked || submissionUnconfirmed || writeBlocked || (lateNoticeRequired && !lateSupplementAcknowledged)) return;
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
        if (res.status >= 500 || res.status === 408 || (typeof error === "object" && error?.code === WORKBOOK_WRITE_UNCONFIRMED)) markSubmissionUnconfirmed();
        return;
      }
      const body = await res.json() as { submission: ClaimPortalSubmission; announcement?: CreditorAnnouncementSummary | null };
      if (!hasWriteReceipt(body?.submission, true)) { markSubmissionUnconfirmed(); return; }
      applyAnnouncementContext(body);
      submission = body.submission;
      feedback = { kind: editing ? "filingUpdated" : "filingSubmitted", at: submission.updatedAt };
      editing = false;
      fillForm(submission);
      captureSavedSnapshot();
      clearTabDrafts();
      // The response already confirmed the save; a subsequent read does not undo it.
      await loadSubmission().catch(() => { error = "networkError"; return false; });
    } catch {
      markSubmissionUnconfirmed();
    } finally {
      resetWrite();
      busy = false;
    }
  }

  function startEdit() {
    editing = true;
    error = null;
    feedback = null;
    if (!draftNamespace) return;
    const draft = loadClaimsPortalDraft(draftNamespace);
    if (draft && draft.editing && (!draft.submissionId || draft.submissionId === (submission?.id ?? null))) {
      applyDraftPayload(draft);
      feedback = { kind: "draftRestored", at: draft.savedAt };
    }
  }

  function cancelEdit() {
    fillForm(submission);
    editing = false;
    captureSavedSnapshot();
    clearTabDrafts();
    error = null;
    feedback = null;
  }
</script>

{#snippet attachmentOptions()}
  {#each Object.entries(labels.attachment) as [type, label] (type)}
    <option value={type}>{label}</option>
  {/each}
{/snippet}

{#snippet attachmentPicker(type: ClaimAttachmentType, reply = false)}
  <div class="upload-action" tabindex="-1">
    {#if upload?.reply === reply}
      <div role="status">
        <span>{upload.name}</span>
        <progress max="3" value={upload.stage === "preparing" ? 0 : upload.stage === "sending" ? 1 : 2} aria-label={upload.name}></progress>
        <p>{upload.stage === "preparing" ? portalCopy.preparingFile : upload.stage === "sending" ? portalCopy.uploading : portalCopy.confirmingUpload}</p>
      </div>
      {#if upload.stage !== "checking"}
        <button class="secondary" type="button" onclick={() => upload?.controller.abort()}>{portalCopy.cancelUpload}</button>
      {/if}
    {:else if writeBlocked && !sessionExpired && !busy && !supplementBusy}
      <p class="hint">{portalCopy.verifyUpload}</p>
      <button type="button" class="secondary" onclick={(event) => {
        returnPoint = { element: event.currentTarget.parentElement!, reply };
        reveal(verificationSection);
      }}>{portalCopy.goToCheck}</button>
    {/if}
    {#each pending.filter(item => item.reply === reply) as failed (failed)}
      <p>{failed.file.name} · {labels.attachment[failed.type]}</p>
      <button type="button" class="secondary" disabled={busy || supplementBusy || writeBlocked || attachmentsLocked || (reply && replyAttachments.length >= 20)}
        onclick={() => void uploadAttachment(failed.file, failed.type, reply)}>{portalCopy.retryFile}</button>
      <button type="button" class="secondary" disabled={busy || supplementBusy}
        onclick={() => { pending = pending.filter(item => item !== failed); }}>{portalCopy.removeRetry}</button>
    {/each}
    <label class="file-picker">
      <span class="secondary">{reply ? portalCopy.chooseSupplementFile : portalCopy.chooseFile}</span>
      <span class="hint">{reply ? portalCopy.replyUploadHint : portalCopy.uploadHint}</span>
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
  </div>
{/snippet}

<svelte:head>
  <title>{caseName ? `${caseName} - ` : ""}{portalCopy.documentTitle}</title>
</svelte:head>

<main class="portal" lang={localeTag(language)} data-refresh-busy={refreshBusy ? "true" : undefined}>
  <header class="hero">
    <WorkspaceLanguagePicker selected={language} label={portalCopy.language} onselect={changeLanguage} />
    <span class="portal-brand">{portalCopy.brand}</span>
    <h1>{caseName || portalCopy.title}</h1>
    {#if caseName}<p>{portalCopy.tagline}</p>{/if}
  </header>

  {#if releaseAvailable}
    <aside class="runtime-update claims-release-notice" role="status">
      <span>{portalCopy.releaseNotice}</span>
      <button type="button" class="secondary" disabled={refreshBusy || releaseRefreshing} onclick={() => void refreshFromReleaseNotice()}>
        {portalCopy.releaseRefresh}
      </button>
      {#if refreshBusy}<p>{refreshCopy.refreshBusy}</p>{/if}
    </aside>
  {/if}

  {#if phase === "form" && sessionExpired}
    <section class="warning" role="alert">
      <strong>{portalCopy.sessionExpired}</strong>
      <button type="button" class="secondary" disabled={busy || supplementBusy} onclick={recheckSession}>{portalCopy.verifyAgain}</button>
    </section>
  {/if}

  {#if announcement}
    <section class="case-banner" aria-label="{portalCopy.caseAnnouncement}">
      <div class="case-heading">
        <Megaphone size={18} aria-hidden="true" />
        <div>
          <h2>{announcement.title}</h2>
        </div>
      </div>
      <dl class="case-details">
        <div><dt>{portalCopy.debtor}</dt><dd>{announcement.debtor_name}</dd></div>
        {#if effectiveFilingDeadline}
          <div><dt>{portalCopy.filingDeadline}</dt><dd><time datetime={effectiveFilingDeadline}>{effectiveFilingDeadline}</time> ({filingZone})</dd></div>
        {:else if !status && announcement.filing_deadline}
          <div>
            <dt>{portalCopy.filingDeadline}</dt>
            <dd role="status">
              {#if checkingStatus || retryingDeadline}
                {portalCopy.checkingLink}
              {:else}
                {portalCopy.deadlineUnavailable}
                <button type="button" class="secondary" onclick={() => void retryDeadline()}>{portalCopy.retryDeadline}</button>
              {/if}
            </dd>
          </div>
        {/if}
        {#if announcement.contact_info}
          <div><dt>{portalCopy.adminContact}</dt><dd>{announcement.contact_info}</dd></div>
        {/if}
      </dl>
      <a href={announcement.path} target="_blank" rel="noopener noreferrer">
        {portalCopy.fullNotice} <ExternalLink size={14} aria-hidden="true" />
      </a>
    </section>
  {:else if effectiveFilingDeadline}
    <p class="hint">{portalCopy.filingDeadline} <time datetime={effectiveFilingDeadline}>{effectiveFilingDeadline}</time> ({filingZone})</p>
  {/if}

  {#if phase === "open"}
    {#if inactiveStatus}
      <section class="warning" role="alert" lang={localeTag(language)}>
        <strong>{inactiveLinkText(language, inactiveStatus)}</strong>
        {#if inactiveStatus.tokenStatus === "paused"}
          <button type="button" class="secondary" onclick={() => void refreshStatus()}>{portalCopy.retrySessionRecovery}</button>
        {/if}
      </section>
    {:else if (checkingStatus && !earlyEntry) || (sessionToken && busy)}
      <p role="status">{portalCopy.checkingLink}</p>
    {:else if restoreFailed}
      <section class="warning" role="alert">
        <strong>{portalCopy.sessionRecoveryFailed}</strong>
        <button type="button" class="secondary" onclick={() => void restoreSession()}>{portalCopy.retrySessionRecovery}</button>
      </section>
    {:else}
    <section class="card" aria-label="{portalCopy.verify}">
      {#if sessionRejected}
        <p role="alert" lang={localeTag(language)}>{portalCopy.sessionReverify}</p>
      {/if}
      {#if rechecking && (!submitted || editing)}
        <p class="hint">{portalCopy.preservedDraft}</p>
      {/if}
      <label>
        {portalCopy.creditorName} <span class="required-mark" aria-hidden="true">*</span>
        <input data-claim-identity="name" bind:value={name} placeholder="{portalCopy.namePlaceholder}" autocomplete="name" required disabled={busy} />
      </label>
      <label>
        {portalCopy.identityCode} <span class="required-mark" aria-hidden="true">*</span>
        <input data-claim-identity="code" bind:value={identityCode} placeholder="{portalCopy.identityPlaceholder}" autocomplete="off" required disabled={busy} />
      </label>
      {#if checkingStatus}
        <p class="hint" role="status">{portalCopy.checkingLink}</p>
      {:else}
        <p class="hint">{portalCopy.openHint}</p>
        <PublicTurnstile {language} copy={verificationCopy} siteKey={challengeSiteKey} onRetryUnavailable={refreshStatus} onRefreshPage={refreshVerificationPage} refreshNotice={refreshCopy.refreshOpenNotice} refreshBlocked={refreshBusy} action={PUBLIC_ACTION.claims} bind:token={turnstileToken} bind:reset={resetTurnstile} />
      {/if}
      <button type="button" class="primary" disabled={checkingStatus || busy || (challengeRequired && !turnstileToken) || !name.trim() || !identityCode.trim()} onclick={() => void openSession()}>
        {busy ? portalCopy.verifying : portalCopy.openFiling}
      </button>
    </section>
    {/if}
  {:else}
    {#if !sessionExpired}
      <div class="verified-bar">
        <p class="ok" role="status">
          {portalCopy.verified}{#if sessionExpiresAt}{portalCopy.validUntil} <time datetime={sessionExpiresAt}>{paperTime(sessionExpiresAt,language)}</time>{/if}{portalCopy.period}
        </p>
        <button type="button" class="secondary leave-btn" disabled={refreshBusy} onclick={leavePortal}>{portalCopy.leavePortal}</button>
      </div>
    {/if}
    {#if submission?.paper}
      <section class="card" aria-label={portalCopy.paperLabel}>
        <h2>{portalCopy.paperLabel}</h2>
        <p>{portalCopy.paperReceived} <time datetime={submission.paper.received}>{submission.paper.received}</time> ({submission.paper.zone})
          {#if submission.paper.review} · {portalCopy.paperReview}{/if}</p>
        {#if paperDraft}<p>{portalCopy.paperPending}</p>{/if}
        {#each submission.paper.additions ?? [] as item}
          <p>{portalCopy.additionVersion} {item.version} · {portalCopy[item.status]} · {portalCopy.paperReceived} {item.received}
            · {portalCopy.recorded} <time datetime={item.at}>{paperTime(item.at,language)}</time></p>
          {#if item.request}<p>{item.request}</p>{/if}
        {/each}
        <p>{portalCopy.paperDispute}</p>
      </section>
    {/if}
    {#if progress.stage || submitted || progress.events.length > 0}
      <section class="card" aria-label="{portalCopy.progress}">
        <h2>{portalCopy.progress}{progress.stage ? portalCopy.progressSeparator + labels.progress[progress.stage] : ""}</h2>
        {#if submission?.submittedAt || submission?.updatedAt || progress.events.length > 0}
          <p class="hint">{portalCopy.timeZoneHint}</p>
        {/if}
        {#if submission?.submittedAt || submission?.updatedAt}
          <dl class="progress-times">
            {#if submission.submittedAt}
              <div><dt>{portalCopy.firstSubmitted}</dt><dd><time datetime={submission.submittedAt}>{paperTime(submission.submittedAt, language)}</time></dd></div>
            {/if}
            {#if submission.updatedAt}
              <div><dt>{portalCopy.lastUpdated}</dt><dd><time datetime={submission.updatedAt}>{paperTime(submission.updatedAt, language)}</time></dd></div>
            {/if}
          </dl>
        {/if}
        {#if progress.events.length > 0}
          <ol class="thread">
            {#each progress.events as event}
              <li>{labels.event[event.stage]} · {labels.roles[claimProgressActorKey(event.actor)]} · <time datetime={event.createdAt}>{paperTime(event.createdAt, language)}</time></li>
            {/each}
          </ol>
        {/if}
      </section>
    {/if}
    {#if decisions.length > 0}
      <section class="card" aria-label="{portalCopy.publishedDecisions}">
        <h2>{portalCopy.decision}</h2>
        {#each decisions as decision, index (decision.version)}
          <details open={index === 0}>
            <summary>{portalCopy.decisionVersion(decision.version, index === 0)} · {paperTime(decision.publishedAt, language)}</summary>
            <dl>
              <dt>{portalCopy.confirmedPrincipal}</dt><dd>{money.format(decision.confirmedPrincipal)}</dd>
              <dt>{portalCopy.confirmedInterest}</dt><dd>{money.format(decision.confirmedInterest)}</dd>
              <dt>{portalCopy.confirmedPenalty}</dt><dd>{money.format(decision.confirmedPenalty)}</dd>
              <dt>{portalCopy.unconfirmedAmount}</dt><dd>{money.format(decision.unconfirmedAmount)}</dd>
              <dt>{portalCopy.reason}</dt><dd>{decision.reason}</dd>
            </dl>
            {#if decision.itemDecisions?.length}
              <ul class="thread">
                {#each decision.itemDecisions as item (item.item_index)}
                  <li>
                    <strong>{item.title || portalCopy.compactItemNumber(item.item_index + 1)} · {labels.nature[item.nature]}</strong>
                    {#if item.collateral_tag}<div>{portalCopy.collateral}{item.collateral_tag}</div>{/if}
                    <div>{portalCopy.itemAmounts(item.confirmed_principal.toFixed(2), item.confirmed_interest.toFixed(2), item.confirmed_penalty.toFixed(2), money.unit)}</div>
                    <div>{portalCopy.unconfirmedItem} {money.format(item.unconfirmed_amount)}</div>
                  </li>
                {/each}
              </ul>
            {/if}
          </details>
        {/each}
      </section>
    {/if}
    {#if challengeRequired && !sessionExpired}
      <section class="card" aria-label="{portalCopy.securityCheck}" bind:this={verificationSection} tabindex="-1">
        {#if writeBlocked}
          <p class="hint">{portalCopy.securityHint}</p>
        {:else}
          <p class="ok">{portalCopy.securityPassed}</p>
        {/if}
        <PublicTurnstile {language} copy={verificationCopy} siteKey={challengeSiteKey} onRetryUnavailable={refreshStatus} onRefreshPage={refreshVerificationPage} refreshNotice={refreshCopy.refreshDraftNotice} refreshBlocked={refreshBusy} action={PUBLIC_ACTION.claimsWrite} bind:token={writeToken} bind:reset={resetWrite} />
        {#if !writeBlocked && returnPoint?.element.isConnected}
          <button type="button" class="secondary" onclick={() => {
            reveal(returnPoint?.element);
            returnPoint = undefined;
          }}>{returnPoint.reply ? portalCopy.returnToReply : portalCopy.returnToFiles}</button>
        {/if}
      </section>
    {/if}
    <ClaimsPortalCasePanel {fetchPortal} currencyCode={activeStatus?.currencyCode} ownSubmissionId={submission?.id ?? null}
      stage={progress.stage} {submitted} {objections} {transfers} {payoutAccount} {writeBlocked} {writeToken} {readError}
      {resetWrite} onobjection={async () => { await loadSubmission(); }} onpayout={(account) => { payoutAccount = account; }} />

    <section class="card" aria-label="{portalCopy.formTitle}">
      {#if submission?.isLateSupplement}
        <p>{portalCopy.lateFeeStatus}{labels.fee[submission.supplementFeeStatus ?? "unpaid"]}</p>
        {#if submission.supplementFeeStatus === "unpaid"}
          <p class="hint">{portalCopy.lateFeePaymentMethod} {submission.supplementFeeNote || portalCopy.lateFeeContactManager}</p>
        {:else if submission.supplementFeeNote}<p class="hint">{submission.supplementFeeNote}</p>{/if}
      {/if}
      {#if submitted}
        <p class="ok">{amendable ? portalCopy.filedEditable
          : attachmentsLocked ? portalCopy.filedConfirmed : portalCopy.filedWithDecisions}</p>
        {#if receiptNo}<p class="receipt-number">{portalCopy.receiptNumber} <code>{receiptNo}</code></p>{/if}
        <div class="actions submission-actions">
          <button type="button" class="secondary" disabled={sessionExpired || busy} onclick={() => void downloadReceipt()}>
            {portalCopy.downloadReceipt}
          </button>
          {#if amendable && !editing}
            <button type="button" class="secondary" disabled={sessionExpired || busy || supplementBusy} onclick={startEdit}>
              {portalCopy.amend}
            </button>
          {/if}
        </div>
      {/if}
      <fieldset class="claim-fields" disabled={formLocked}>
        <legend>{portalCopy.items}</legend>
        {#each items as item, index (item.key)}
          <fieldset class="claim-item">
            <legend>{portalCopy.itemNumber(index + 1)}</legend>
            <div class="row">
              <label>
                {portalCopy.claimName}
                <input bind:value={item.title} maxlength="512" required />
              </label>
              <label>
                {portalCopy.claimNature}
                <select bind:value={item.nature}>
                  {#each Object.entries(labels.nature) as [nature, label] (nature)}
                    <option value={nature}>{label}</option>
                  {/each}
                </select>
              </label>
            </div>
            <div class="row amounts">
              <label>
                {portalCopy.principalLabel(money.unit)}
                <input type="number" min="0" step="0.01" bind:value={item.principal} />
              </label>
              <label>
                {portalCopy.fixedInterestLabel(money.unit)}
                <input type="number" min="0" step="0.01" bind:value={item.fixed_interest} />
              </label>
              <label>
                {portalCopy.penaltyLabel(money.unit)}
                <input type="number" min="0" step="0.01" bind:value={item.penalty} />
              </label>
            </div>
            <details class="item-interest" open={!!(item.interest_start || item.interest_end || item.annual_rate !== undefined || item.rate_segments?.length)}>
              <summary>{portalCopy.itemInterestOptions}</summary>
              <p class="hint">{portalCopy.itemInterestHint}</p>
              <div class="row amounts">
                <label>{portalCopy.itemInterestStart}<input type="date" bind:value={item.interest_start} /></label>
                <label>{portalCopy.itemInterestEnd}<input type="date" bind:value={item.interest_end} /></label>
                <label>{portalCopy.itemAnnualRate}<input type="number" min="0" step="any" bind:value={item.annual_rate} /></label>
              </div>
              {#if item.rate_segments?.length}<p class="hint">{portalCopy.segmentsPrefix} {item.rate_segments.length} {portalCopy.segmentsSuffix}</p>{/if}
            </details>
            {#if item.nature === "secured" || item.nature === "construction_priority" || item.collateral_tag.trim()}
              <label>{portalCopy.collateralTag}<input maxlength="256" bind:value={item.collateral_tag} /></label>
            {/if}
            <label>
              {portalCopy.priorityClaim}
              <textarea rows="2" maxlength="4096" bind:value={item.priority_claim}></textarea>
            </label>
            <label>
              {portalCopy.itemNote}
              <textarea rows="2" maxlength="4096" bind:value={item.note}></textarea>
            </label>
            {#if (!submitted || editing) && items.length > 1}
              <button type="button" class="secondary remove-item" onclick={() => { items = items.filter((row) => row.key !== item.key); }}>
                {portalCopy.removeItemNumber(index + 1)}
              </button>
            {/if}
          </fieldset>
        {/each}
        {#if !submitted || editing}
          <button type="button" class="secondary add-item" onclick={() => { items = [...items, itemForm()]; }}>{portalCopy.addItem}</button>
        {/if}
        <dl class="row amounts totals">
          <div><dt>{portalCopy.totalPrincipal}</dt><dd>{money.format(totals.principal ?? 0)}</dd></div>
          <div><dt>{portalCopy.totalFixedInterest}</dt><dd>{money.format(totals.fixed_interest ?? 0)}</dd></div>
          <div><dt>{portalCopy.totalPenalty}</dt><dd>{money.format(totals.penalty ?? 0)}</dd></div>
        </dl>
        <div class="interest-fields">
          <h2>{portalCopy.interestOptions}</h2>
          <p class="hint">{portalCopy.interestHint}</p>
          <div class="row amounts">
            <label>
              {portalCopy.annualRate}
              <input type="number" min="0" step="any" bind:value={rateAnnual} />
            </label>
            <label>
              {portalCopy.interestStart}
              <input type="date" bind:value={interestStart} />
            </label>
            <label>
              {portalCopy.interestEnd}
              <input type="date" bind:value={interestEnd} />
              <small>{portalCopy.interestEndHint}</small>
            </label>
          </div>
          <details open={Boolean(rateSegmentsJson)}>
            <summary>{portalCopy.rateSchedule}</summary>
            <label>
              {portalCopy.rateScheduleHint}
              <textarea rows="3" bind:value={rateSegmentsJson} placeholder={SEGMENTS_PLACEHOLDER}></textarea>
            </label>
          </details>
        </div>
        <label>
          {portalCopy.statement}
          <textarea rows="3" maxlength="8192" bind:value={statement}></textarea>
        </label>
      </fieldset>

      <div class="attachments">
        <h2>{portalCopy.attachments}</h2>
        {#if uploadUnconfirmed || incompleteAttachmentCount > 0}
          <p role="status">{portalCopy.uploadIncomplete}</p>
        {/if}
        <ul>
          {#each attachments as item (item.id)}
            <li>{labels.attachment[item.attachmentType ?? "other"]} · {item.fileName ?? portalCopy.unnamedAttachment}</li>
          {:else}
            <li class="muted">{portalCopy.emptyAttachments}</li>
          {/each}
        </ul>
        {#if !attachmentsLocked}
          <p class="hint">{#if !submitted}{portalCopy.attachmentRequired}{/if}{portalCopy.attachmentFormats}</p>
          <div class="row">
            <label>
              {portalCopy.attachmentType}
              <select bind:value={attachmentType} disabled={busy || supplementBusy}>
                {@render attachmentOptions()}
              </select>
            </label>
            {@render attachmentPicker(attachmentType)}
          </div>
        {/if}
      </div>

      {#if !paperDraft && (!submitted || (amendable && editing))}
        {#if lateNoticeRequired}
          <section class="warning" aria-labelledby="late-supplement-notice">
            <h2 id="late-supplement-notice">{portalCopy.lateNotice}</h2>
            <p>{portalCopy.lateDeadline} <time datetime={effectiveFilingDeadline ?? undefined}>{effectiveFilingDeadline}</time> ({filingZone}){language === "en" ? "." : "。"}</p>
            <p>{portalCopy.lateNoticeBody}</p>
            {#if activeStatus?.supplementFeeStandard}
              <p>{portalCopy.lateFeeStandard}{activeStatus.supplementFeeStandard}</p>
            {/if}
            <p class="hint">{portalCopy.lateFeePaymentMethod} {portalCopy.lateFeeContactManager}</p>
            <label class="reply-attachment">
              <input type="checkbox" required bind:checked={lateSupplementAcknowledged} disabled={formLocked} />
              {portalCopy.acknowledgeLate}
            </label>
          </section>
        {/if}
        <div class="actions">
          {#if editing}
            <button type="button" class="secondary" disabled={busy || supplementBusy} onclick={cancelEdit}>{portalCopy.cancelAmend}</button>
          {/if}
          {#if submissionUnconfirmed}
            <button type="button" class="secondary" disabled={refreshBusy} onclick={() => void refreshVerificationPage()}>{portalCopy.checkWriteOutcome}</button>
          {/if}
          <button type="button" class="secondary" disabled={formLocked || submissionUnconfirmed} onclick={() => void saveDraft()}>{portalCopy.saveDraft}</button>
          <button type="button" class="primary" disabled={formLocked || submissionUnconfirmed || writeBlocked || (lateNoticeRequired && !lateSupplementAcknowledged)} onclick={() => void submitClaim()}>
            {editing ? portalCopy.resubmit : portalCopy.submit}
          </button>
        </div>
      {/if}
      {#if feedback}<p class="ok" role="status">{portalCopy[feedback.kind]}{feedback.kind === "filingUpdated" || feedback.kind === "filingSubmitted" ? " · " : ""}{paperTime(feedback.at, language)}</p>{/if}

      {#if supplements.length > 0 || submitted}
        <div class="supplements">
          <h2>{portalCopy.supplementRequests}</h2>
          {#if supplements.length === 0}
            <p class="muted">{portalCopy.emptySupplements}</p>
          {:else}
            <ul class="thread">
              {#each supplements as msg}
                <li class={msg.direction === "manager_request" ? "from-manager" : "from-creditor"}>
                  <div class="meta">
                    {msg.direction === "manager_request" ? portalCopy.administratorRequest : portalCopy.myReply}
                    · {paperTime(msg.createdAt, language)}
                  </div>
                  <div class="msg">{msg.body}</div>
                  {#if msg.dueAt}
                    <p class="hint">{portalCopy.supplementDue}<time datetime={msg.dueAt}>{paperTime(msg.dueAt, language)}</time></p>
                  {/if}
                  {#if msg.attachmentIds?.length}
                    <p class="hint">{portalCopy.linkedAttachments}{msg.attachmentIds.map((id) => attachmentNames.get(id) ?? id).join(language === "en" ? ", " : "、")}</p>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          {#if managerRequests.length > 0 && !attachmentsLocked}
            <label>
              {portalCopy.chooseRequest}
              <select bind:value={requestId} disabled={busy || supplementBusy}>
                {#each managerRequests as request}
                  <option value={request.id}>{paperTime(request.createdAt, language)} · {request.body?.slice(0, 40)}</option>
                {/each}
              </select>
            </label>
            <label>
              {portalCopy.reply}
              <textarea rows="3" maxlength="4000" bind:value={supplementReply} disabled={supplementBusy}></textarea>
            </label>
            <div class="row">
              <label>
                {portalCopy.replyAttachmentType}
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
                  {labels.attachment[item.attachmentType ?? "other"]} · {item.fileName ?? portalCopy.unnamedAttachment}
                </label>
              {/if}
            {/each}
            <button type="button" class="secondary" disabled={busy || supplementBusy || writeBlocked || !requestId || supplementReply.trim().length === 0} onclick={() => void sendSupplementReply()}>
              {supplementBusy ? portalCopy.sending : portalCopy.sendReply}
            </button>
          {/if}
        </div>
      {/if}

    </section>
  {/if}

  {#if errorText && !restoreFailed && (phase !== "open" || !inactiveStatus || errorText !== inactiveLinkText(language, inactiveStatus))}
    <div class="error" role="alert" lang={localeTag(language)}>{errorText}</div>
  {/if}
</main>

<style>
  /* Stay in the document flow at every width, including the full-entry
     fallback which also loads the application's fixed notice style. */
  .claims-release-notice {
    position: static;
    z-index: auto;
    right: auto;
    bottom: auto;
    max-width: none;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--warning-bg, #fff7ed);
    color: var(--text-1);
    box-shadow: none;
    font: inherit;
  }
  .claims-release-notice span { flex: 1 1 185px; min-width: 0; overflow-wrap: anywhere; }
  .claims-release-notice button { white-space: normal; }
  .claims-release-notice p { flex: 1 1 100%; margin: 0; }
  /* 外部债权人门户：与名册会议页同一套 token（暖白纸张 + 主色绿），不另起配色。 */
  .portal {
    display: grid;
    gap: 16px;
    max-width: 760px;
    margin: 0 auto;
    padding: 40px 20px 72px;
    color: var(--text-1);
  }
  .verified-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .verified-bar p {
    margin: 0;
  }
  .leave-btn {
    flex-shrink: 0;
  }
  .hero h1 {
    margin: 0 0 6px;
    font-size: var(--fs-2xl);
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .portal-brand {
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
  .upload-action progress { display: block; width: 100%; margin: 6px 0; }
  .upload-action { min-width: 0; overflow-wrap: anywhere; display: grid; gap: 8px; align-content: center; }
  .upload-action p { margin: 0; }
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
  .verified-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .verified-bar p {
    margin: 0;
  }
  .leave-btn {
    flex-shrink: 0;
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
  .required-mark { color: var(--error); font-weight: 700; }
  @media (max-width: 640px) {
    .portal { padding: 24px 12px; overflow-wrap: anywhere; }
    input:not([type="checkbox"]), select, textarea { font-size: max(16px, var(--fs-md)); }
    button, .file-picker .secondary { min-height: 44px; }
    .card { padding: 18px 14px; }
    .row, .row.amounts { grid-template-columns: minmax(0, 1fr); }
    .actions { flex-direction: column-reverse; align-items: stretch; }
  }
</style>
