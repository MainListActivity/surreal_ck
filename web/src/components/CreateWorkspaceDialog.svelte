<script lang="ts">
  import { listRetries, slowListMessage } from "../lib/workspace-list-progress";
  import { listTimeout } from "../lib/workspace-read-request";
  import { hostedProviderLink } from "../lib/provider-links";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import { api, authFetch } from "../lib/api";
  import { trialStorage, trialJobId } from "../lib/trial-resume";
  import { parseUserFromToken, getToken, refresh } from "../lib/auth";
  import { onDestroy, onMount } from "svelte";
  import { switchWorkspace } from "../lib/switch-workspace.svelte";
  import { getWebRuntimeConfig } from "../runtime-config";
  import { prepareWorkspaceTransport } from "../lib/surreal";
  import { followTrialJob } from "../lib/trial-job";
  import type { TrialJobProgress } from "@surreal-ck/shared/pro-trial-job";
  import { localeTag } from "../lib/i18n/locale";
  import { trialText } from "../lib/i18n/trial-text";
  import {
    issueText,
    trialCapacityLabel,
    trialExclusion,
    trialExpiryNotice,
    trialFormat,
    trialStartIssue,
    workspaceCatalog,
    workspaceError,
    type WorkspaceIssue,
  } from "../lib/i18n/workspace";

  /** 关闭对话框（取消或成功后）；由父组件控制可见性（父用 {#if} 挂载）。 */
  let { onclose, oncreated }: { onclose?: () => void; oncreated?: () => void } = $props();

  let accounts = $state<{ key: string; name: string }[]>([]);
  let accountKey = $state("");
  let preview = $state<{ revision: string; researchRate: number; startedAt: string; endsAt: string; allowance: number; collections: { key: string; label: string }[]; capacity: { label: string; limit: number }[]; reminderHours: number[]; excludes: string[]; expiry: string; fixture: boolean } | null>(null);
  let confirmed = $state(false);
  let loading = $state(true);
  const copy = $derived($workspaceCatalog.messages);
  const language = $derived($workspaceCatalog.language);
  const format = $derived(trialFormat(language));
  // 保存原请求的公开字段，恢复时锁定名称/账户，避免同一幂等键改成另一请求。
  const subject = parseUserFromToken(getToken())?.subject;
  const storage = trialStorage(subject, localStorage, sessionStorage);
  const savedRequest = (() => {
    try {
      const v: unknown = JSON.parse(storage.getItem("pro-trial-pending-request") ?? "null");
      if (typeof v !== "object" || v === null || !("name" in v) || !("slug" in v) || !("accountKey" in v) || !("key" in v)) return null;
      if (typeof v.name !== "string" || typeof v.slug !== "string" || typeof v.accountKey !== "string" || typeof v.key !== "string") return null;
      const offerRevision = "offerRevision" in v && typeof v.offerRevision === "string" ? v.offerRevision : undefined;
      return { name: v.name, slug: v.slug, accountKey: v.accountKey, key: v.key, offerRevision };
    } catch { return null; }
  })();
  let requestLocked = $state(savedRequest !== null);
  // 只有恢复上次未完成的请求时才提示“正在恢复”，首次提交不提示。
  let resumed = $state(savedRequest !== null);
  let requestKey = savedRequest?.key ?? crypto.randomUUID();
  let requestRevision = savedRequest?.offerRevision;
  let jobId = $state<string | null>(null);
  onMount(() => { void loadAccounts(); });
  async function loadAccounts() {
    try {
      if (!await refresh()) {
        error = { key: "signIn" };
        return;
      }
      if (savedRequest?.offerRevision && !jobId) {
        const id = await trialJobId(savedRequest.accountKey, savedRequest.key);
        const lookup = await api.api["pro-trial"].jobs[":id"].$get({ param: { id } }, { init: { signal: dialogLifetime.signal } });
        if (lookup.status !== 404) jobId = id;
      }
      if (jobId) {
        await startOrFollow();
        if (jobId || pendingEnter) return;
      }
      const res = await api.api["pro-trial"].accounts.$get();
      if (!res.ok) {
        error = { key: "eligibilityFailed" };
        return;
      }
      accounts = await res.json();
      accountKey = savedRequest?.accountKey ?? accounts[0]?.key ?? "";
      if (accountKey) await loadPreview();
    } catch (e) { error = workspaceError("trialUnavailable", e); }
    finally { loading = false; }
  }
  async function loadPreview() {
    const requestedAccount = accountKey;
    preview = null; confirmed = false;
    try {
      const res = await api.api["pro-trial"].preview.$get({ query: { accountKey, key: requestKey } });
      if (!res.ok) {
        error = { key: "previewFailed" };
        return;
      }
      const offered = await res.json();
      if (accountKey === requestedAccount) preview = offered;
    } catch (e) { error = workspaceError("trialUnavailable", e); }
  }
  let name = $state(savedRequest?.name ?? "");
  let slug = $state(savedRequest?.slug ?? "");
  let submitting = $state(false);
  let queueEstimate = $state<{ minSeconds: number; maxSeconds: number }>();
  let progress = $state<TrialJobProgress | "queued" | null>(null);
  const progressText = $derived(progress === null ? "" : progress === "queued" ? copy.provisioning.queued
    : progress.stage === "templates" ? copy.provisioning.templates(format.number(progress.completed), format.number(progress.total))
    : copy.provisioning[progress.stage]);
  const dialogLifetime = new AbortController();
  onDestroy(() => dialogLifetime.abort());
  let error = $state<WorkspaceIssue | null>(null);
  const errorText = $derived(error?.detail === listTimeout ? slowListMessage(language, true) : error ? issueText(error, language, copy) : "");
  /** 非空时表示 workspace 已建但 token scope 没切，展示「重试进入」按钮。 */
  let pendingEnter = $state<string | null>(null);
  let retrying = $state(false);

  // 任务登记后可以关闭；再次打开时从任务 ID 恢复进度。
  let open = $state(true);

  function handleOpenChange(next: boolean) {
    if (next) return;
    if ((submitting && !jobId) || retrying) {
      open = true;
      return;
    }
    onclose?.();
  }

  /** name → 默认 slug：小写、空白转连字符、去掉非法字符。后端用同样的 SLUG_PATTERN 把关。 */
  function slugify(value: string): string {
    return value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
  }

  // slug 未被用户手动编辑时，跟随 name 自动派生。
  let slugTouched = $state(savedRequest !== null);
  $effect(() => {
    if (!slugTouched) slug = slugify(name);
  });

  // 无计费账户（自助注册新用户）时试用根本不可达：隐藏表单与提交按钮，只留说明与关闭，
  // 避免「表单可填但提交永久禁用且无解释」的死路。
  const ineligible = $derived(!loading && accounts.length === 0 && jobId === null);
  const canSubmit = $derived(!submitting && (jobId !== null ||
    (name.trim().length > 0 && slug.length > 0 && preview !== null && confirmed && !loading)));

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!canSubmit) return;
    await startOrFollow();
  }

  async function startOrFollow(): Promise<void> {
    error = null;
    pendingEnter = null;
    submitting = true;
    try {
      if (!await refresh()) {
        error = { key: "sessionExpired" };
        return;
      }
      if (dialogLifetime.signal.aborted) return;
      if (subject !== parseUserFromToken(getToken())?.subject) {
        error = { key: "sessionExpired" };
        return;
      }
      const original = { name: name.trim(), slug, accountKey: accountKey || savedRequest?.accountKey || "", key: requestKey };
      if (!jobId) {
        requestRevision ??= preview!.revision;
        storage.setItem("pro-trial-pending-request", JSON.stringify({ ...original, offerRevision: requestRevision }));
        requestLocked = true;
      }
      // 趁开通任务运行时加载首页代码。实际授权、连接和读表仍由选库成功后启动。
      void import("../screens/WorkspaceScreen.svelte").catch(() => undefined);
      const outcome = await followTrialJob({
        jobId,
        post: signal => authFetch("/api/pro-trial/start?mode=async", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...original, offerRevision: requestRevision }), signal,
        }),
        get: (id, signal) => api.api["pro-trial"].jobs[":id"].$get({ param: { id } }, { init: { signal } }),
        accepted: id => {
          jobId = id;
        },
        progress: (value, wait) => { progress = value; queueEstimate = wait; },
        cancellation: dialogLifetime.signal,
      });
      progress = null;
      if (dialogLifetime.signal.aborted) return;
      if (outcome.kind === "timeout") {
        error = { key: jobId ? "trialJobProgressTimeout" : "trialProgressTimeout" };
        return;
      }
      if (outcome.kind === "error") {
        const { code, detail, status } = outcome;
        jobId = null;
        if (code === "trial-expired") {
          storage.removeItem("pro-trial-pending-request");
          requestKey = crypto.randomUUID();
          requestRevision = undefined;
          requestLocked = false;
          await loadPreview();
        } else if (code === "trial-offer-changed") {
          requestRevision = undefined;
          storage.setItem("pro-trial-pending-request", JSON.stringify(original));
          await loadPreview();
        }
        if (status === 400 || code === "trial-slug-conflict") {
          storage.removeItem("pro-trial-pending-request");
          requestKey = crypto.randomUUID();
          requestRevision = undefined;
          requestLocked = false;
        }
        error = trialStartIssue(code, detail);
        return;
      }
      pendingEnter = outcome.result.slug;
      jobId = null;
      storage.removeItem("pro-trial-pending-request");
      await retryEnter();
    } catch (e) {
      if (!dialogLifetime.signal.aborted) error = workspaceError("submissionFailed", e);
    } finally {
      progress = null;
      submitting = false;
      resumed = requestLocked && pendingEnter === null;
    }
  }

  async function retryEnter(): Promise<void> {
    if (!pendingEnter) return;
    retrying = true;
    const cancel = prepareWorkspaceTransport(getWebRuntimeConfig()?.surrealUrl ?? "");
    dialogLifetime.signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await switchWorkspace(pendingEnter, { afterTrial: true });
      if (result.ok) {
        oncreated?.();
        onclose?.();
      } else if (result.reason === "refresh-failed") {
        error = { key: "sessionExpired" };
      } else {
        error = { key: "enterFailed", detail: result.message };
      }
    } finally {
      dialogLifetime.signal.removeEventListener("abort", cancel);
      cancel();
      retrying = false;
    }
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Content class="create-workspace" lang={localeTag(language)} closeLabel={copy.close}>
    <Dialog.Header>
      <Dialog.Title>{copy.trialTitle}</Dialog.Title>
    </Dialog.Header>

    <form onsubmit={submit}>
      {#if !jobId && !submitting && !pendingEnter}
        {#if loading}<p role="status">{copy.checkingEligibility}</p>
        {:else if accounts.length === 0}
          <p>{copy.notEligible}</p>
          <p>{copy.trialExitHint}</p>
          <p>{copy.inviteHint}</p>
        {:else}
          <label class="field"><span>{copy.billingAccount}</span><select bind:value={accountKey} onchange={() => void loadPreview()} disabled={requestLocked}>
            {#each accounts as account}<option value={account.key}>{account.name}</option>{/each}
          </select></label>
        {/if}
      {/if}
      {#if resumed}<p>{copy.restoredRequest}</p>{/if}
      {#if preview}
        <div aria-label={copy.trialScope}>
          {#if preview.fixture}<p>{copy.fixture}</p>{/if}
          <p>{copy.trialWindow(format.datetime(preview.startedAt), format.datetime(preview.endsAt))}</p>
          <p>{copy.trialCollections(format.list(preview.collections.map(c => trialText(c.label, language))))}</p>
          <p>{copy.trialAllowance(format.number(preview.allowance), format.number(preview.researchRate))}</p>
          <p>{copy.trialCapacity(format.list(preview.capacity.map(c => copy.trialCapacityItem(trialCapacityLabel(c.label, copy), format.number(c.limit)))))}</p>
          <p>{copy.trialExclusions(format.clauses(preview.excludes.map(value => trialExclusion(value, copy)).filter(value => value !== null)))}</p>
          <p>{copy.trialExpiry(trialExpiryNotice(preview.expiry, copy))}</p>
          <p>{copy.trialReminders(format.list(preview.reminderHours.map(format.number)))}</p>
          <p>{copy.trialSemanticSearch}</p>
          <label><input type="checkbox" bind:checked={confirmed} disabled={submitting} />{copy.confirmScope}</label>
        </div>
      {/if}
      {#if !ineligible}
      <label class="field">
        <span>{copy.name}</span>
        <input
          type="text"
          bind:value={name}
          placeholder={copy.nameExample}
          autocomplete="off"
          disabled={submitting || requestLocked}
        />
      </label>

      <label class="field">
        <span>{copy.slug}</span>
        <input
          type="text"
          value={slug}
          oninput={(e) => {
            slugTouched = true;
            slug = e.currentTarget.value.toLowerCase();
          }}
          placeholder="litigation"
          autocomplete="off"
          disabled={submitting || requestLocked}
        />
        <small>{copy.slugHint}</small>
      </label>
      {/if}

      {#if progressText}
        <p role="status">{progressText}</p>
        {#if progress === "queued" && queueEstimate}
          <p>{copy.provisioning.queueEstimate(format.number(queueEstimate.minSeconds), format.number(queueEstimate.maxSeconds))}</p>
        {:else if progress && progress !== "queued" && progress.stage === "queued" && progress.waitSeconds}
          <p>{copy.provisioning.templateQueue(format.number(progress.waitSeconds))}</p>
        {/if}
        {#if progress && progress !== "queued" && progress.stage === "templates" && progress.total > 0}
          <progress value={progress.completed} max={progress.total} aria-label={progressText}></progress>
          {#if progress.remainingSeconds && progress.completed < progress.total}
            <p>{copy.provisioning.estimate(format.number(Math.ceil(progress.remainingSeconds / 5) * 5))}</p>
          {/if}
        {/if}
        {#if jobId}<small>{copy.provisioning.background}</small>{/if}
      {:else if errorText}
        <p class="error" role="alert">{errorText}</p>
      {/if}

      {#if retrying && $listRetries}<p role="status">{slowListMessage(language)}</p>{/if}
      <div class="actions">
        {#if pendingEnter}
          <button type="button" class="retry" disabled={retrying} onclick={retryEnter}>
            {retrying ? copy.retryingEnter : copy.retryEnter}
          </button>
        {/if}
        <button type="button" class="cancel" disabled={submitting && !jobId} onclick={() => onclose?.()}>
          {jobId || submitting || pendingEnter ? copy.close : copy.cancel}
        </button>
        {#if ineligible}
        {#if hostedProviderLink(language === "zh" ? "trial" : "earlyAccess")}
        <a
          class="confirm exit-action"
          href={hostedProviderLink(language === "zh" ? "trial" : "earlyAccess")}
          target="_blank"
          rel="noreferrer"
        >
          {copy.trialExitLinkLabel}
        </a>
        {/if}
        {:else}
        <button type="submit" class="confirm" disabled={!canSubmit}>
          {submitting ? copy.starting : jobId ? copy.provisioning.resume : resumed ? copy.retryStart : copy.start}
        </button>
        {/if}
      </div>
    </form>
  </Dialog.Content>
</Dialog.Root>

<style>
  :global(.create-workspace) {
    width: min(28rem, calc(100vw - 2rem));
    max-width: min(28rem, calc(100vw - 2rem));
    max-height: 90vh;
    overflow-y: auto;
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .field > span {
    font-size: 0.85rem;
    font-weight: 650;
    color: #344054;
  }
  .field input {
    border: 1px solid var(--border-dark);
    border-radius: 6px;
    padding: 0.55rem 0.65rem;
    font: inherit;
    color: var(--text-1);
  }
  .field input:focus {
    outline: 2px solid var(--primary);
    outline-offset: 0;
    border-color: var(--primary);
  }
  .field small {
    color: #667085;
    font-size: 0.75rem;
  }

  .error {
    margin: 0;
    color: var(--error);
    font-size: 0.85rem;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  .actions button,
  .actions .exit-action {
    border-radius: 6px;
    padding: 0.5rem 0.9rem;
    font: inherit;
    font-weight: 650;
    cursor: pointer;
  }
  .actions .exit-action {
    display: inline-block;
    text-decoration: none;
    font-size: 0.9rem;
    line-height: 1.45;
    box-sizing: border-box;
  }
  .actions button:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }
  .cancel {
    border: 1px solid var(--border-dark);
    background: var(--surface-2);
    color: #344054;
  }
  .confirm {
    border: 1px solid var(--primary);
    background: var(--primary);
    color: #ffffff;
  }
  .retry {
    border: 1px solid var(--warning);
    background: #fff7ed;
    color: var(--warning);
    margin-right: auto;
  }
</style>
