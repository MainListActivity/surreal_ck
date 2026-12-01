<script lang="ts">
  import { onMount } from "svelte";
  import { ExternalLink, Megaphone } from "@lucide/svelte";
  import type { CreditorAnnouncementSummary } from "@surreal-ck/shared/creditor-announcements";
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
    formatClaimPortalTime,
    isClaimNature,
    summarizeClaimItems,
    type ClaimAttachmentType,
    type ClaimItem,
    type ClaimPortalAttachment,
    type ClaimPortalSubmission,
    type ClaimPortalSupplement,
    type ClaimProgressEvent,
    type ClaimProgressStage,
    type PublishedClaimDecision,
  } from "@surreal-ck/shared/claims-portal";
  import { buildPortalInterestDraft, hasCompleteClaimRateSegment } from "../lib/claims-interest";
  import { creditorApiUrl, fetchPublicAnnouncementSummary } from "../lib/creditor-announcements-api";

  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  let writeToken = $state("");
  let resetWrite = $state<() => void>(() => {});
  const challengeRequired = import.meta.env.PROD || !!import.meta.env.VITE_TURNSTILE_SITEKEY;

  let { slug, token }: { slug: string; token: string } = $props();

  let announcement = $state<CreditorAnnouncementSummary | null>(null);
  let workspaceName = $state("");
  const caseName = $derived(announcement?.case_name || workspaceName);
  const initialAnnouncement = new AbortController();
  onMount(() => {
    void fetchPublicAnnouncementSummary(slug, initialAnnouncement.signal).then((summary) => {
      if (!initialAnnouncement.signal.aborted) announcement = summary;
    }).catch(() => undefined);
    return () => initialAnnouncement.abort();
  });

  function applyAnnouncementContext(body: { announcement?: CreditorAnnouncementSummary | null }) {
    if (body.announcement === undefined) return;
    initialAnnouncement.abort();
    announcement = body.announcement;
  }

  type ClaimItemForm = Pick<ClaimItem, "title" | "nature"> & {
    key: number;
    principal?: number;
    fixed_interest?: number;
    penalty?: number;
    priority_claim: string;
    note: string;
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
  let sessionExpiresAt = $state("");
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
  let requestId = $state("");
  let replyAttachments = $state<string[]>([]);
  let supplementReply = $state("");
  let supplementBusy = $state(false);
  let editing = $state(false);
  const writeBlocked = $derived(challengeRequired && !writeToken);
  const submitted = $derived(submission?.status != null && submission.status !== "draft");
  const receiptNo = $derived(claimReceiptNo(submission?.id));
  const attachmentsLocked = $derived(submission?.status === "closed" || (submission?.portalStage ?? progress.stage) === "final");
  const amendable = $derived(canAmendClaim(submission?.status, progress.stage) && !attachmentsLocked);
  const formLocked = $derived(busy || supplementBusy || (submitted && (!editing || !amendable)));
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
    note: item.note.trim() || null,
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
      note: item?.note ?? "",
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
    rateAnnual = firstSegment && hasCompleteClaimRateSegment(firstSegment) ? firstSegment.annual_rate : undefined;
    rateSegmentsJson = segments && segments.length > 1 ? JSON.stringify(segments, null, 2) : "";
  }

  function portalUrl(suffix: string): string {
    return creditorApiUrl(`/api/claims-portal/${encodeURIComponent(slug)}/${encodeURIComponent(token)}${suffix}`);
  }

  async function readError(res: Response): Promise<string> {
    try {
      const body = await res.json() as { error?: { message?: string; code?: string } };
      const message = body.error?.message;
      return message && /\p{Script=Han}/u.test(message) ? message : `请求失败（${res.status}），请稍后重试`;
    } catch {
      return `请求失败（${res.status}），请稍后重试`;
    }
  }

  async function openSession() {
    if (busy || (challengeRequired && !turnstileToken)) return;
    busy = true;
    error = null;
    try {
      const res = await fetch(portalUrl("/session"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), identityCode: identityCode.trim(), turnstileToken }),
      });
      if (!res.ok) {
        error = await readError(res);
        return;
      }
      const body = await res.json() as { exp?: number; announcement?: CreditorAnnouncementSummary | null };
      applyAnnouncementContext(body);
      if (await loadSubmission()) {
        sessionExpiresAt = typeof body.exp === "number" && Number.isFinite(body.exp) ? new Date(body.exp).toISOString() : "";
        fillForm(submission);
        phase = "form";
      }
    } catch {
      error = requestFailed;
    } finally {
      if (phase === "open") resetTurnstile();
      busy = false;
    }
  }

  async function loadSubmission() {
    const res = await fetch(portalUrl("/submission"), { credentials: "include" });
    if (!res.ok) {
      error = await readError(res);
      return false;
    }
    const body = await res.json() as {
      submission?: ClaimPortalSubmission | null;
      attachments?: ClaimPortalAttachment[];
      supplements?: ClaimPortalSupplement[];
      progress?: typeof progress;
      decisions?: PublishedClaimDecision[];
      announcement?: CreditorAnnouncementSummary | null;
      workspaceName?: string;
    };
    applyAnnouncementContext(body);
    workspaceName = body.workspaceName ?? "";
    submission = body.submission ?? null;
    attachments = body.attachments ?? [];
    supplements = body.supplements ?? [];
    progress = body.progress ?? { stage: null, events: [] };
    decisions = body.decisions ?? [];
    if (!managerRequests.some((row) => row.id === requestId)) {
      requestId = managerRequests.at(-1)?.id ?? "";
    }
    return true;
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
      const res = await fetch(portalUrl("/submission"), {
        method: "PUT",
        credentials: "include",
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
    const text = supplementReply.trim();
    if (busy || supplementBusy || writeBlocked || !requestId || text.length === 0) return;
    supplementBusy = true;
    error = null;
    try {
      const res = await fetch(portalUrl("/submission/supplement"), {
        method: "POST",
        credentials: "include",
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
      const res = await fetch(portalUrl("/attachments"), {
        method: "POST",
        credentials: "include",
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
    if (formLocked || writeBlocked) return;
    const payload = draftPayload();
    if (!payload) return;
    busy = true;
    error = null;
    feedback = null;
    try {
      const res = await fetch(portalUrl("/submission/submit"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-turnstile-token": writeToken },
        body: JSON.stringify(payload),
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
    <h1>债权申报</h1>
    <p>请按管理人提供的链接填写。系统不会向你展示名册中的其他信息。</p>
  </header>

  {#if announcement}
    <section class="case-banner" aria-label="案件公告">
      <div class="case-heading">
        <Megaphone size={18} aria-hidden="true" />
        <div>
          <h2>{announcement.case_name}</h2>
          <p>{announcement.title}</p>
        </div>
      </div>
      <dl class="case-details">
        <div><dt>债务人</dt><dd>{announcement.debtor_name}</dd></div>
        {#if announcement.filing_deadline}
          <div><dt>申报截止日期（北京时间）</dt><dd><time datetime={announcement.filing_deadline}>{announcement.filing_deadline}</time></dd></div>
        {/if}
        {#if announcement.contact_info}
          <div><dt>管理人联系方式</dt><dd>{announcement.contact_info}</dd></div>
        {/if}
      </dl>
      <a href={announcement.path} target="_blank" rel="noopener noreferrer">
        查看完整公告 <ExternalLink size={14} aria-hidden="true" />
      </a>
    </section>
  {/if}

  {#if phase === "open"}
    <section class="card" aria-label="打开会话">
      <label>
        姓名 / 名称
        <input bind:value={name} autocomplete="name" disabled={busy} />
      </label>
      <label>
        唯一识别码
        <input bind:value={identityCode} autocomplete="off" disabled={busy} />
      </label>
      <PublicTurnstile action={PUBLIC_ACTION.claims} bind:token={turnstileToken} bind:reset={resetTurnstile} />
      <button type="button" class="primary" disabled={busy || (challengeRequired && !turnstileToken) || !name.trim() || !identityCode.trim()} onclick={() => void openSession()}>
        {busy ? "校验中…" : "进入申报"}
      </button>
    </section>
  {:else}
    <p class="ok" role="status">
      身份已核验{#if sessionExpiresAt}，本次会话有效至 <time datetime={sessionExpiresAt}>{formatClaimPortalTime(sessionExpiresAt)}</time>（北京时间）{/if}。
    </p>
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
          </details>
        {/each}
      </section>
    {/if}
    <section class="card" aria-label="申报表单">
      {#if challengeRequired && !attachmentsLocked}
        {#if writeBlocked}
          <p class="hint">提交申报、回复补正或上传附件前，请完成安全验证。</p>
        {:else}
          <p class="ok">安全验证已通过，可上传附件或提交申报。</p>
        {/if}
        <PublicTurnstile action={PUBLIC_ACTION.claimsWrite} bind:token={writeToken} bind:reset={resetWrite} />
      {/if}
      {#if submitted}
        <p class="ok">{amendable ? "申报已提交。管理人确认前，你可以修改申报明细或补传附件。" : "申报已结案。你可以下载申报回执和往来记录。"}</p>
        {#if receiptNo}<p class="receipt-number">申报回执编号 <code>{receiptNo}</code></p>{/if}
        <div class="actions submission-actions">
          <a href={portalUrl("/submission.pdf")} rel="noreferrer">下载申报回执与往来记录（PDF）</a>
          {#if amendable && !editing}
            <button type="button" class="secondary" disabled={busy || supplementBusy} onclick={startEdit}>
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
        <div class="actions">
          {#if editing}
            <button type="button" class="secondary" disabled={busy || supplementBusy} onclick={cancelEdit}>取消修改</button>
          {/if}
          <button type="button" class="secondary" disabled={formLocked} onclick={() => void saveDraft()}>保存草稿</button>
          <button type="button" class="primary" disabled={formLocked || writeBlocked} onclick={() => void submitClaim()}>
            {editing ? "重新提交申报" : "提交申报"}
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

  {#if error}
    <div class="error" role="alert">{error}</div>
  {/if}
</main>

<style>
  .portal {
    max-width: 720px;
    margin: 0 auto;
    padding: 32px 20px 64px;
    color: var(--text-1, #0f172a);
  }
  .hero h1 {
    margin: 0 0 8px;
    font-size: 1.6rem;
  }
  .hero p {
    margin: 0 0 20px;
    color: var(--text-2, #475569);
  }
  .case-banner {
    display: grid;
    gap: 13px;
    margin-bottom: 18px;
    padding: 16px 19px;
    border: 1px solid #c7d9eb;
    border-left: 4px solid #235c91;
    border-radius: 12px;
    background: #f1f6fc;
    color: #172a40;
    overflow-wrap: anywhere;
  }
  .case-heading { display: flex; align-items: flex-start; gap: 10px; }
  .case-heading :global(svg) { flex: none; margin-top: 3px; color: #235c91; }
  .case-heading h2 { margin: 0; font-size: 1.12rem; font-weight: 700; }
  .case-heading p { margin: 2px 0 0; color: #475e76; font-size: 0.9rem; }
  .case-details {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
    gap: 9px 16px;
  }
  .case-details dt { color: #475e76; font-size: 0.8rem; }
  .case-details dd { margin: 2px 0 0; font-weight: 550; white-space: pre-wrap; }
  .case-banner a {
    justify-self: start;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: #185889;
    font-weight: 650;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
    padding: 20px;
    border-radius: 16px;
    background: var(--surface, #fff);
    border: 1px solid var(--border, #e2e8f0);
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.06);
  }
  label {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
    font-size: 0.9rem;
    font-weight: 600;
  }
  input, textarea, select {
    min-width: 0;
    max-width: 100%;
    font: inherit;
    font-weight: 400;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--border, #cbd5e1);
  }
  .file-picker { align-content: center; justify-items: start; }
  .file-picker .secondary { padding: 10px 14px; border-radius: 10px; cursor: pointer; }
  .file-picker:focus-within .secondary { outline: 2px solid currentColor; outline-offset: 2px; }
  .file-picker:has(input:disabled) { opacity: 0.6; }
  .file-picker:has(input:disabled) .secondary { cursor: default; }
  .row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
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
    font-weight: 650;
  }
  .claim-item {
    margin: 0;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid var(--border, #e2e8f0);
  }
  .claim-item > legend {
    padding-inline: 4px;
    font-size: 0.9rem;
    font-weight: 600;
  }
  .totals {
    margin: 0;
    padding: 12px;
    border-radius: 10px;
    background: var(--surface-2, #f1f5f9);
  }
  .totals dt {
    font-size: 0.85rem;
  }
  .totals dd {
    margin: 4px 0 0;
    font-weight: 650;
    overflow-wrap: anywhere;
  }
  .progress-times {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 24px;
    margin: 0;
  }
  .progress-times dt { color: var(--text-2, #64748b); font-size: 0.85rem; }
  .progress-times dd { margin: 4px 0 0; font-weight: 650; }
  .interest-fields h2, .interest-fields p {
    margin: 0;
  }
  .interest-fields h2, .supplements h2 {
    font-size: 1rem;
  }
  .supplements h2 {
    margin: 0 0 8px;
  }
  .supplements {
    grid-template-columns: minmax(0, 1fr);
    max-width: 100%;
  }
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
    border-radius: 10px;
    padding: 10px 12px;
    font-size: 0.85rem;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .thread .from-manager {
    background: rgba(59, 130, 246, 0.08);
    border-left: 3px solid #3b82f6;
  }
  .thread .from-creditor {
    background: rgba(34, 197, 94, 0.08);
    border-left: 3px solid #22c55e;
  }
  .thread .meta {
    color: var(--text-2, #475569);
    font-size: 0.75rem;
    margin-bottom: 3px;
  }
  .thread .msg {
    white-space: pre-wrap;
  }
  .attachments h2 {
    margin: 0;
    font-size: 1rem;
  }
  .attachments li {
    overflow-wrap: anywhere;
  }
  .hint, .muted {
    color: var(--text-2, #64748b);
    font-size: 0.85rem;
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
  }
  button {
    border: 0;
    border-radius: 10px;
    padding: 10px 14px;
    font: inherit;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .primary {
    background: #0f766e;
    color: #fff;
  }
  .secondary {
    background: #e2e8f0;
    color: #0f172a;
  }
  .error {
    margin-top: 16px;
    padding: 12px 14px;
    border-radius: 10px;
    background: #fef2f2;
    color: #b91c1c;
  }
  .ok {
    margin: 0;
    padding: 10px 12px;
    border-radius: 10px;
    background: #ecfdf5;
    color: #047857;
  }
  @media (max-width: 640px) {
    .portal { padding-inline: 12px; }
    .card { padding-inline: 14px; }
    .row, .row.amounts { grid-template-columns: minmax(0, 1fr); }
  }
</style>
