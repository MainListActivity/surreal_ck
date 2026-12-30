<script lang="ts">
  import { hostedPrice } from "../lib/hosted-prices";
  import { getWebRuntimeConfig } from "../runtime-config";
  import BusinessExport from "../components/BusinessExport.svelte";
  import { onMount } from "svelte";
  import { AlertCircle, RefreshCw, Save, Share2, ShieldCheck, Trash2, UserPlus } from "@lucide/svelte";
  import type { ActivationSummaryV2 } from "@surreal-ck/shared";
  import EmptyState from "../components/EmptyState.svelte";
  import QuotaOverview from "../components/quota/QuotaOverview.svelte";
  import { getToken, login, parseUserFromToken, refresh as renewSession } from "../lib/auth";
  import { checkoutReauthenticationPath, emailVerificationResendUrl } from "../lib/email-verification";
  import { api, authFetch } from "../lib/api";
  import { verifiedCheckoutLink } from "../lib/workspace-direct-checkout";
  import { billingCatalog } from "../lib/i18n/billing";
  import {
    addMember,
    loadMembers,
    removeMember,
    resendActivation,
    updateMemberRole,
    type WorkspaceMember,
  } from "../lib/members-data";
  import { canWriteSharedStructure, isWorkspaceAdmin } from "../lib/permissions.svelte";
  import { renameWorkspace } from "../lib/workspace-meta-data";
  import { getSurreal } from "../lib/surreal";
  import { localeTag } from "../lib/i18n/locale";
  import { checkoutNotice, type CheckoutIssue, settingsCatalog, settingsCheckoutError, settingsIssueText, settingsRoleLabel, settingsStageLabel, type SettingsIssue } from "../lib/i18n/settings";
  import {
    shareActivationSummary,
    withdrawActivationSummary,
  } from "../lib/activation-summary";
  import { buildActivationSummaryV2 } from "../lib/activation-outcomes";
  import {
    getConnectionState,
    getCurrentUser,
    getCurrentWorkspace,
    setCurrentWorkspaceName,
  } from "../lib/workspace-store.svelte";

  const language = $derived($settingsCatalog.language);
  const copy = $derived($settingsCatalog.messages);
  const connectionState = $derived(getConnectionState());
  const workspace = $derived(getCurrentWorkspace());
  const currentUser = $derived(getCurrentUser());
  const canManage = $derived(canWriteSharedStructure());
  const isAdmin = $derived(isWorkspaceAdmin());
  const workspaceSlug = $derived(workspace?.slug ?? "");

  let members = $state<WorkspaceMember[]>([]);
  let loading = $state(true);
  let loadError = $state<SettingsIssue | null>(null);
  let workspaceNameDraft = $state("");
  let syncedWorkspaceSlug = $state("");
  let syncedWorkspaceName = $state("");
  let renameWriting = $state(false);
  let renameError = $state<SettingsIssue | null>(null);
  let renameOk = $state(false);
  let emailDraft = $state("");
  let displayNameDraft = $state("");
  let roleDraft = $state<"participant" | "admin">("participant");
  let writing = $state(false);
  let actionError = $state<SettingsIssue | null>(null);
  let actionOk = $state<"resent" | "added" | "updated" | "removed" | null>(null);
  let loadedSlug = $state("");
  let summaryPreview = $state<ActivationSummaryV2 | null>(null);
  let summaryWriting = $state(false);
  let summaryMessage = $state<"shared" | "withdrawn" | null>(null);
  let summaryError = $state<SettingsIssue | null>(null);
  let hostedCheckout = $state<{ slug: string; available: boolean; seatLimit: number | null; billingAdminRequired?: boolean;
    plans?: string[]; legacyVerificationPending?: boolean; checkoutState?: "checking" | "other-admin" | "paid" } | null>(null);
  let checkoutPlan = $state("");
  let checkoutSeats = $state<number | undefined>(3);
  const canChooseCheckout = $derived(Boolean(checkoutPlan && hostedCheckout?.plans?.includes(checkoutPlan)
    && checkoutSeats !== undefined && Number.isInteger(checkoutSeats) && checkoutSeats >= 3 && checkoutSeats <= 100));
  const blockedCheckout = $derived(hostedCheckout?.checkoutState === "other-admin" || hostedCheckout?.checkoutState === "paid");
  let checkoutLoadFailed = $state(false);
  let checkoutPending = $state(false);
  let checkoutError = $state<CheckoutIssue | null>(null);
  let checkoutErrorSlug = $state<string | null>(null);
  const needsVerification = $derived(checkoutErrorSlug === workspaceSlug && checkoutError?.kind === "unverified");
  // Linking to the verification page does not promise delivery. The IdP decides
  // whether this signed-in account may send, only after the user opens the page.
  const resendUrl = $derived(emailVerificationResendUrl(getWebRuntimeConfig()?.oidc.issuer, localeTag(language)));
  const notice = $derived(checkoutErrorSlug === workspaceSlug && checkoutError
    ? checkoutNotice(checkoutError, copy, Boolean(resendUrl))
    : hostedCheckout?.slug === workspaceSlug && hostedCheckout.checkoutState
      ? checkoutNotice({ kind: hostedCheckout.checkoutState }, copy) : null);
  let renewalFailed = $state(false);
  let reloginPending = $state(false);

  const seatLimit = $derived(hostedCheckout?.slug === workspaceSlug ? hostedCheckout.seatLimit : null);

  const workspaceOriginalName = $derived((workspace?.name ?? "").trim());
  const trimmedWorkspaceName = $derived(workspaceNameDraft.trim());
  const workspaceNameDirty = $derived(trimmedWorkspaceName !== workspaceOriginalName);
  const canSaveWorkspaceName = $derived(
    canManage && !renameWriting && trimmedWorkspaceName.length > 0 && workspaceNameDirty && workspaceSlug !== "",
  );
  const canAdd = $derived(canManage && !writing && emailDraft.trim().length > 0 && workspaceSlug !== "");

  onMount(() => {
    if (connectionState === "open" && workspaceSlug) {
      loadedSlug = workspaceSlug;
      void refresh();
    }
  });

  $effect(() => {
    if (connectionState !== "open" || !workspaceSlug || loadedSlug === workspaceSlug) return;
    loadedSlug = workspaceSlug;
    checkoutError = null;
    checkoutErrorSlug = null;
    checkoutPlan = "";
    checkoutSeats = 3;
    void refresh();
  });

  $effect(() => {
    const nextSlug = workspace?.slug ?? "";
    const nextName = workspace?.name ?? "";
    if (nextSlug === syncedWorkspaceSlug && nextName === syncedWorkspaceName) return;
    syncedWorkspaceSlug = nextSlug;
    syncedWorkspaceName = nextName;
    workspaceNameDraft = nextName;
    renameError = null;
    renameOk = false;
  });

  async function refresh() {
    if (isAdmin && workspaceSlug) void loadHostedCheckout(workspaceSlug);
    loading = true;
    loadError = null;
    try {
      members = await loadMembers(getSurreal());
      if (canManage) summaryPreview = await buildActivationSummaryV2(getSurreal());
    } catch (err) {
      members = [];
      loadError = { key: "membersLoad", detail: err instanceof Error ? err.message : String(err) };
    } finally {
      loading = false;
    }
  }

  let checkoutRevision = 0;
  async function loadHostedCheckout(slug: string) {
    const revision = ++checkoutRevision;
    checkoutLoadFailed = false;
    try {
      const response = await api.api.workspaces[":slug"].billing.checkout.$get({ param: { slug } });
      if (!response.ok) throw new Error("checkout-unavailable");
      const status = await response.json();
      if (slug === workspaceSlug && revision === checkoutRevision) {
        hostedCheckout = { slug, ...status };
        if (!status.plans?.some(plan => plan === checkoutPlan)) checkoutPlan = status.plans?.[0] ?? "";
      }
    } catch {
      if (slug !== workspaceSlug || revision !== checkoutRevision) return;
      hostedCheckout = null;
      checkoutLoadFailed = true;
    }
  }

  async function startHostedCheckout() {
    const slug = workspaceSlug;
    if (!isAdmin || !slug || checkoutPending || !canChooseCheckout || blockedCheckout) return;
    const selection = { planCode: checkoutPlan, seats: checkoutSeats, locale: language };
    checkoutPending = true;
    renewalFailed = false;
    try {
      if (needsVerification) {
        const previous = getToken();
        const renewed = await renewSession({ force: true }).catch(() => null);
        if (slug !== workspaceSlug || !isAdmin) return;
        if (!renewed || renewed === previous || renewed !== getToken() || parseUserFromToken(renewed)?.emailVerified !== true) {
          renewalFailed = true;
          return;
        }
      }
      const response = await authFetch(`/api/workspaces/${encodeURIComponent(slug)}/billing/checkout`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(selection),
        redirect: "error",
      });
      if (slug !== workspaceSlug) return;
      if (response.ok) {
        const href = verifiedCheckoutLink(await response.json(), slug);
        if (!href) throw new Error("unexpected fixed checkout link");
        window.location.assign(href);
        return;
      }
      const body: unknown = await response.json();
      if (slug === workspaceSlug) {
        checkoutErrorSlug = slug;
        checkoutError = settingsCheckoutError(response.status, body);
      }
    } catch {
      if (slug === workspaceSlug) {
        checkoutErrorSlug = slug;
        checkoutError = { kind: "unavailable" };
      }
    } finally {
      checkoutPending = false;
    }
  }

  async function signInForCheckout() {
    const returnTo = checkoutReauthenticationPath(workspaceSlug, checkoutErrorSlug);
    if (!returnTo || !needsVerification || !isAdmin || !renewalFailed || reloginPending) return;
    reloginPending = true;
    try {
      // The OIDC callback receives a fixed, local workspace/settings path, not an
      // external return URL or a payment URL. Checkout still requires a new click.
      await login(returnTo, { force: true });
    } catch {
      reloginPending = false;
    }
  }

  async function shareSummary() {
    if (!summaryPreview || !workspaceSlug) return;
    summaryWriting = true;
    summaryError = null;
    summaryMessage = null;
    const result = await shareActivationSummary(workspaceSlug, summaryPreview);
    summaryWriting = false;
    if (!result.ok) summaryError = { key: "summary", detail: result.message };
    else summaryMessage = "shared";
  }

  async function withdrawSummary() {
    if (!workspaceSlug || !globalThis.confirm(copy.workspace.withdrawConfirm)) return;
    summaryWriting = true;
    summaryError = null;
    summaryMessage = null;
    const result = await withdrawActivationSummary(workspaceSlug);
    summaryWriting = false;
    if (!result.ok) summaryError = { key: "summary", detail: result.message };
    else summaryMessage = "withdrawn";
  }

  function metricText(metric: { state: string; count?: number | null }): string {
    const labels = copy.workspace.metric;
    if (metric.state === "unknown") return labels.unknown;
    if (metric.state === "not_applicable") return labels.not_applicable;
    if (metric.state === "failed") return labels.failed;
    const count = metric.count == null ? "" : `${number(metric.count)} · `;
    return `${count}${metric.state === "completed" ? labels.completed : labels.incomplete}`;
  }

  function percent(value: number | null): string {
    return value === null
      ? "—"
      : new Intl.NumberFormat(localeTag(language), { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
  }

  function number(value: number | null | undefined): string {
    return value == null ? "—" : new Intl.NumberFormat(localeTag(language)).format(value);
  }

  async function submitWorkspaceName() {
    if (!canSaveWorkspaceName) return;
    renameWriting = true;
    renameError = null;
    renameOk = false;
    const result = await renameWorkspace(workspaceSlug, workspaceNameDraft);
    renameWriting = false;
    if (!result.ok) {
      renameError = { key: "rename", detail: result.message };
      return;
    }
    workspaceNameDraft = result.name;
    syncedWorkspaceName = result.name;
    setCurrentWorkspaceName(result.name);
    renameOk = true;
  }

  async function submitMember() {
    if (!canAdd) return;
    writing = true;
    actionError = null;
    actionOk = null;
    const result = await addMember(workspaceSlug, {
      email: emailDraft,
      displayName: displayNameDraft,
      isAdmin: roleDraft === "admin",
    });
    writing = false;
    if (!result.ok) {
      actionError = { key: "memberWrite", detail: result.message };
      return;
    }
    emailDraft = "";
    displayNameDraft = "";
    roleDraft = "participant";
    actionOk = "added";
    await refresh();
  }

  async function resend(member: WorkspaceMember) {
    if (writing || !canManage || !member.pending) return;
    const slug = workspaceSlug;
    writing = true;
    actionError = null;
    actionOk = null;
    const result = await resendActivation(slug, member.id);
    writing = false;
    if (workspaceSlug !== slug) return;
    if (result === "accepted") actionOk = "resent";
    else actionError = { key: result };
  }

  function isSelf(member: WorkspaceMember): boolean {
    return currentUser?.email !== undefined && currentUser.email === member.email;
  }

  async function changeRole(member: WorkspaceMember, isAdmin: boolean) {
    if (writing || member.isAdmin === isAdmin) return;
    if (isSelf(member) && !globalThis.confirm(copy.workspace.confirmSelfRole)) return;
    writing = true;
    actionError = null;
    actionOk = null;
    const result = await updateMemberRole(workspaceSlug, member.id, isAdmin);
    writing = false;
    if (!result.ok) {
      actionError = { key: "memberWrite", detail: result.message };
      return;
    }
    actionOk = "updated";
    await refresh();
  }

  async function remove(member: WorkspaceMember) {
    if (writing) return;
    const message = isSelf(member) ? copy.workspace.confirmRemoveSelf : copy.workspace.confirmRemove(member.email);
    if (!globalThis.confirm(message)) return;
    writing = true;
    actionError = null;
    actionOk = null;
    const result = await removeMember(workspaceSlug, member.id);
    writing = false;
    if (!result.ok) {
      actionError = { key: "memberWrite", detail: result.message };
      return;
    }
    actionOk = "removed";
    await refresh();
  }

  function roleLabel(isAdmin: boolean): string {
    return settingsRoleLabel(isAdmin ? "admin" : "participant", copy);
  }

  function workspaceRoleLabel(role: string | undefined): string {
    return settingsRoleLabel(role, copy);
  }
</script>

<section class="workspace-settings" lang={localeTag(language)}>
  <header class="page-head">
    <div>
      <h1>{copy.workspace.title}</h1>
      <p>{workspace?.name ?? workspace?.slug ?? copy.workspace.currentWorkspace}</p>
    </div>
    <button type="button" class="ghost-btn" disabled={loading} onclick={() => void refresh()}>
      <RefreshCw size={15} />{copy.workspace.refresh}
    </button>
  </header>

  {#if isAdmin && workspaceSlug}
    <section class="settings-section">
      {#key workspaceSlug}<BusinessExport slug={workspaceSlug} dbName={workspace?.dbName ?? ""} currentWorkspace={getCurrentWorkspace} name={workspaceOriginalName} english={language === "en"} />{/key}
    </section>
  {/if}

  {#if isAdmin && hostedCheckout?.slug === workspaceSlug && hostedCheckout.available}
    <div id="workspace-checkout" class="checkout">
      {#if !blockedCheckout && hostedCheckout.plans?.length}
        <label>
          {copy.workspace.checkoutPlan}
          <select bind:value={checkoutPlan} disabled={checkoutPending}>
            {#each hostedCheckout.plans as plan (plan)}
              {@const planNames = $billingCatalog.messages.plans as Record<string, string>}
              <option value={plan}>{planNames[plan] ?? plan} {hostedPrice(plan, language)}</option>
            {/each}
          </select>
        </label>
        <label>
          {copy.workspace.checkoutSeats}
          <input type="number" min="3" max="100" step="1" bind:value={checkoutSeats} disabled={checkoutPending} />
        </label>
        {#if canChooseCheckout && checkoutSeats}
          <strong aria-live="polite">{hostedPrice(checkoutPlan, language, checkoutSeats)}</strong>
        {/if}
        <p>{copy.workspace.checkoutConfirmOnPaddle}</p>
        <button type="button" class="primary-btn" disabled={checkoutPending || !canChooseCheckout} onclick={() => void startHostedCheckout()}>
          {checkoutPending ? copy.workspace.preparingCheckout : needsVerification ? copy.workspace.checkoutContinue
            : hostedCheckout.checkoutState === "checking" ? copy.workspace.checkoutCheckAgain : copy.workspace.upgradeToPaid}
        </button>
      {:else if blockedCheckout}
        <button type="button" class="ghost-btn" disabled={checkoutPending} onclick={() => { checkoutError = null; void loadHostedCheckout(workspaceSlug); }}>
          {copy.workspace.checkoutCheckAgain}
        </button>
      {:else}
        <p role="status">{copy.workspace.checkoutPriceUnavailable}</p>
      {/if}
      {#if notice}
        <p class="action-msg error" role="alert">{notice.message}</p>
        {#if renewalFailed && needsVerification}
          <p role="alert">{copy.workspace.checkoutRenewFailed}</p>
          <button type="button" class="ghost-btn" disabled={reloginPending} onclick={() => void signInForCheckout()}>
            {copy.workspace.checkoutReauthenticate}
          </button>
        {/if}
        {#if notice.action && resendUrl && !checkoutPending}
          <a class="ghost-btn" href={resendUrl} target="_blank" rel="noopener noreferrer">{notice.action}</a>
        {/if}
      {/if}
    </div>
  {:else if isAdmin && hostedCheckout?.slug === workspaceSlug && hostedCheckout.legacyVerificationPending}
    <p id="workspace-checkout" class="action-msg" role="status">{copy.workspace.checkoutLegacyPending}</p>
    <button type="button" class="ghost-btn" onclick={() => void loadHostedCheckout(workspaceSlug)}>{copy.workspace.checkoutCheckAgain}</button>
  {:else if isAdmin && hostedCheckout?.slug === workspaceSlug && hostedCheckout.billingAdminRequired}
    <p class="action-msg" role="status">{copy.workspace.checkoutBillingAdmin}</p>
  {:else if isAdmin && checkoutLoadFailed}
    <p class="action-msg" role="status">{copy.workspace.checkoutRetry}</p>
  {/if}

  <section class="settings-section" aria-label={copy.workspace.basics}>
    <div class="section-head">
      <div>
        <h2>{copy.workspace.basics}</h2>
        <p>{copy.workspace.basicsHint}</p>
      </div>
      {#if !canManage}
        <span class="readonly-badge">{copy.workspace.readonly}</span>
      {/if}
    </div>

    <form class="basic-form" onsubmit={(event) => { event.preventDefault(); void submitWorkspaceName(); }}>
      <label>
        <span>{copy.displayName}</span>
        <input
          type="text"
          bind:value={workspaceNameDraft}
          maxlength="80"
          readonly={!canManage}
          disabled={renameWriting}
          oninput={() => {
            renameError = null;
            renameOk = false;
          }}
        />
      </label>
      <label>
        <span>{copy.workspace.workspaceIdentifier}</span>
        <input type="text" value={workspaceSlug || "—"} readonly />
      </label>
      <label>
        <span>{copy.workspace.currentRole}</span>
        <input type="text" value={workspaceRoleLabel(workspace?.role)} readonly />
      </label>
      {#if canManage}
        <button type="submit" class="primary-btn" disabled={!canSaveWorkspaceName}>
          <Save size={15} />{renameWriting ? copy.saving : copy.save}
        </button>
      {/if}
    </form>

    {#if renameError}
      <p class="action-msg error">{settingsIssueText(renameError, language, copy)}</p>
    {:else if renameOk}
      <p class="action-msg ok">{copy.saved}</p>
    {/if}
  </section>

  {#if workspaceSlug}
    {#key workspaceSlug}
      <QuotaOverview slug={workspaceSlug} />
    {/key}
  {/if}

  {#if canManage}
    <section class="settings-section" aria-label={copy.workspace.summaryTitle}>
      <div class="section-head">
        <div>
          <h2>{copy.workspace.summaryTitle}</h2>
          <p>{copy.workspace.summaryHint}</p>
        </div>
        <span class="readonly-badge">{copy.workspace.contract}</span>
      </div>
      {#if summaryPreview}
        <div class="summary-preview">
          <div><span>{copy.workspace.stage}</span><strong>{settingsStageLabel(summaryPreview.stage, copy)}</strong></div>
          <div><span>{copy.workspace.firstLogin}</span><strong>{number(summaryPreview.progress.members.firstLoginCompleted)} / {number(summaryPreview.progress.members.total)}</strong></div>
          <div><span>{copy.workspace.workbooks}</span><strong>{metricText({ ...summaryPreview.progress.workbooks, count: summaryPreview.progress.workbooks.count })}</strong></div>
          <div><span>{copy.workspace.imports}</span><strong>{number(summaryPreview.progress.imports.completed)} / {number(summaryPreview.progress.imports.outcomeUnknown)}</strong></div>
          <div><span>{copy.workspace.checks}</span><strong>{number(summaryPreview.progress.checks.completed)} / {number(summaryPreview.progress.checks.failed)}</strong></div>
          <div><span>{copy.workspace.reviews}</span><strong>{number(summaryPreview.progress.reviews.completed)} / {number(summaryPreview.progress.reviews.pending)}</strong></div>
          <div><span>{copy.workspace.firstReview}</span><strong>{metricText(summaryPreview.outcomes.firstReview)} · {copy.workspace.minutes(number(summaryPreview.outcomes.firstReview.durationMinutes))}</strong></div>
          <div><span>{copy.workspace.importQuality}</span><strong>{percent(summaryPreview.outcomes.importQuality.failureRate)} / {percent(summaryPreview.outcomes.importQuality.rejectionRate)}</strong></div>
          <div><span>{copy.workspace.issueResolution}</span><strong>{metricText(summaryPreview.outcomes.issueResolution)} · {percent(summaryPreview.outcomes.issueResolution.rate)}</strong></div>
          <div><span>{copy.workspace.collaboration}</span><strong>{metricText(summaryPreview.outcomes.collaboration)} · {copy.workspace.humanActors(number(summaryPreview.outcomes.collaboration.humanActors))}</strong></div>
          <div><span>{copy.workspace.nextWeek}</span><strong>{metricText(summaryPreview.outcomes.nextWeekUpdate)}</strong></div>
          <div><span>{copy.workspace.period}</span><strong>{summaryPreview.period.startedAt.slice(0, 10)} — {summaryPreview.period.endedAt.slice(0, 10)}</strong></div>
          <div><span>{copy.workspace.source}</span><strong>{copy.workspace.sourceValue}</strong></div>
        </div>
        <details class="summary-definitions">
          <summary>{copy.workspace.definitions}</summary>
          <ul>
            <li>{copy.workspace.metrics.members} · {summaryPreview.progress.members.source}</li>
            <li>{copy.workspace.metrics.workbooks} · {summaryPreview.progress.workbooks.source}</li>
            <li>{copy.workspace.metrics.imports} · {summaryPreview.progress.imports.source}</li>
            <li>{copy.workspace.metrics.checks} · {summaryPreview.progress.checks.source}</li>
            <li>{copy.workspace.metrics.reviews} · {summaryPreview.progress.reviews.source}</li>
            <li>{copy.workspace.metrics.firstReview} · {summaryPreview.outcomes.firstReview.source}</li>
            <li>{copy.workspace.metrics.importQuality} · {summaryPreview.outcomes.importQuality.source}</li>
            <li>{copy.workspace.metrics.issueResolution} · {summaryPreview.outcomes.issueResolution.source}</li>
            <li>{copy.workspace.metrics.collaboration} · {summaryPreview.outcomes.collaboration.source}</li>
            <li>{copy.workspace.metrics.nextWeekUpdate} · {summaryPreview.outcomes.nextWeekUpdate.source}</li>
          </ul>
        </details>
        <div class="summary-actions">
          <button type="button" class="primary-btn" disabled={summaryWriting} onclick={() => void shareSummary()}>
            <Share2 size={15} />{summaryWriting ? copy.processing : copy.workspace.share}
          </button>
          <button type="button" class="danger-text-btn" disabled={summaryWriting} onclick={() => void withdrawSummary()}>
            {copy.workspace.withdraw}
          </button>
        </div>
      {:else}
        <p class="action-msg error">{copy.workspace.previewUnavailable}</p>
      {/if}
      {#if summaryError}<p class="action-msg error">{settingsIssueText(summaryError, language, copy)}</p>{/if}
      {#if summaryMessage}<p class="action-msg ok">{copy.workspace[summaryMessage]}</p>{/if}
    </section>
  {/if}

  <section class="settings-section" aria-label={copy.workspace.members}>
    <div class="section-head">
      <div>
        <h2>{copy.workspace.members}</h2>
        <p>{copy.workspace.memberCount(members.length)}{seatLimit ? ` · ${copy.workspace.seatsPurchased(seatLimit)}` : ""}</p>
      </div>
      {#if !canManage}
        <span class="readonly-badge">{copy.workspace.readonly}</span>
      {/if}
    </div>

    {#if canManage}
      {#if seatLimit === 0}
        <p class="action-msg error" role="status">{copy.workspace.seatsExpired}</p>
      {:else if seatLimit !== null && !loading && members.length >= seatLimit}
        <p class="action-msg error" role="status">
          {members.length > seatLimit ? copy.workspace.seatsExceeded : copy.workspace.seatsFull}{copy.workspace.seatsHintTail}
        </p>
      {/if}
      <form class="invite-form" onsubmit={(event) => { event.preventDefault(); void submitMember(); }}>
        <label>
          <span>{copy.email}</span>
          <input
            type="email"
            bind:value={emailDraft}
            placeholder="name@example.com"
            autocomplete="off"
            disabled={writing}
            oninput={() => {
              actionError = null;
              actionOk = null;
            }}
          />
        </label>
        <label>
          <span>{copy.displayName}</span>
          <input
            type="text"
            bind:value={displayNameDraft}
            placeholder={copy.workspace.optional}
            maxlength="120"
            disabled={writing}
            oninput={() => {
              actionError = null;
              actionOk = null;
            }}
          />
        </label>
        <label>
          <span>{copy.role}</span>
          <select bind:value={roleDraft} disabled={writing}>
            <option value="participant">{copy.roles.participant}</option>
            <option value="admin">{copy.roles.admin}</option>
          </select>
        </label>
        <button type="submit" class="primary-btn" disabled={!canAdd}>
          <UserPlus size={15} />{writing ? copy.processing : copy.workspace.addMember}
        </button>
      </form>
    {/if}

    {#if actionError}
      <p class="action-msg error">{settingsIssueText(actionError, language, copy)}</p>
    {:else if actionOk}
      <p class="action-msg ok" role="status">{copy.workspace[actionOk]}</p>
    {/if}

    {#if loadError}
      <EmptyState
        icon={AlertCircle}
        title={copy.workspace.loadMembersFailed}
        desc={settingsIssueText(loadError, language, copy)}
        action={copy.retry}
        onAction={() => void refresh()}
      />
    {:else if loading}
      <div class="loading">{copy.loading}</div>
    {:else}
      <div class="member-list">
        <div class="list-head" aria-hidden="true">
          <span>{copy.workspace.member}</span>
          <span>{copy.role}</span>
          <span>{copy.workspace.status}</span>
          <span>{copy.workspace.actions}</span>
        </div>
        {#each members as member (member.id)}
          <div class="member-row">
            <div class="member-main">
              <span class="avatar">{(member.displayName ?? member.email).slice(0, 1).toUpperCase()}</span>
              <div>
                <strong>{member.displayName ?? member.email}</strong>
                <small>{member.email}</small>
              </div>
            </div>
            <div class="role-cell">
              {#if canManage}
                <select
                  aria-label={copy.workspace.roleOf(member.email)}
                  value={member.isAdmin ? "admin" : "participant"}
                  disabled={writing}
                  onchange={(event) => void changeRole(member, (event.currentTarget as HTMLSelectElement).value === "admin")}
                >
                  <option value="participant">{copy.roles.participant}</option>
                  <option value="admin">{copy.roles.admin}</option>
                </select>
              {:else}
                <span class="role-pill"><ShieldCheck size={13} />{roleLabel(member.isAdmin)}</span>
              {/if}
            </div>
            <div class="status-cell">
              <span class:pending={member.pending}>{member.pending ? copy.workspace.pending : copy.workspace.active}</span>
            </div>
            <div class="actions-cell">
              {#if canManage}
                {#if member.pending}
                  <button type="button" class="ghost-btn" disabled={writing}
                    onclick={() => void resend(member)}>{copy.workspace.resend}</button>
                {/if}
                <button
                  type="button"
                  class="danger-btn"
                  disabled={writing}
                  title={copy.workspace.removeMember}
                  aria-label={copy.workspace.removeNamed(member.email)}
                  onclick={() => void remove(member)}
                >
                  <Trash2 size={15} />
                </button>
              {:else}
                <span class="muted">—</span>
              {/if}
            </div>
          </div>
        {/each}
        {#if members.length === 0}
          <div class="empty-row">{copy.workspace.noMembers}</div>
        {/if}
      </div>
    {/if}
  </section>
</section>

<style>
  .workspace-settings {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 22px;
    padding: 32px;
    overflow-y: auto;
    background: var(--bg);
  }

  .page-head,
  .section-head,
  .basic-form,
  .invite-form,
  .member-row,
  .list-head {
    display: flex;
    align-items: center;
  }

  .page-head {
    justify-content: space-between;
    gap: 18px;
  }

  .page-head h1,
  .section-head h2 {
    margin: 0;
    color: var(--text-1);
  }

  .page-head h1 {
    font-size: 22px;
    font-weight: 700;
  }

  .page-head p,
  .section-head p {
    margin: 5px 0 0;
    color: var(--text-3);
    font-size: 13px;
  }

  .settings-section {
    display: flex;
    max-width: 920px;
    flex-direction: column;
    gap: 16px;
    padding: 22px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
  }

  .checkout {
    display: grid;
    justify-items: start;
    gap: 10px;
    max-width: 68ch;
  }

  .section-head {
    justify-content: space-between;
    gap: 16px;
  }

  .section-head h2 {
    font-size: 16px;
    font-weight: 700;
  }

  .basic-form {
    display: grid;
    grid-template-columns: minmax(240px, 1.2fr) minmax(160px, .8fr) minmax(140px, .7fr) auto;
    gap: 12px;
    align-items: end;
  }

  .invite-form {
    display: grid;
    grid-template-columns: minmax(220px, 1fr) minmax(180px, .8fr) 140px auto;
    gap: 12px;
    align-items: end;
  }

  .summary-preview {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }

  .summary-preview div {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 5px;
    padding: 12px;
    border-radius: 9px;
    background: var(--bg);
  }

  .summary-preview span { color: var(--text-3); font-size: 11px; }
  .summary-preview strong { color: var(--text-1); font-size: 13px; }
  .summary-definitions { color: var(--text-2); font-size: 12px; }
  .summary-definitions summary { cursor: pointer; font-weight: 600; }
  .summary-definitions ul { margin: 8px 0 0; padding-left: 20px; }
  .summary-definitions li + li { margin-top: 4px; }
  .summary-actions { display: flex; align-items: center; gap: 12px; }
  .danger-text-btn { border: 0; background: transparent; color: var(--error); cursor: pointer; }

  label {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 6px;
  }

  label span {
    color: var(--text-2);
    font-size: 12px;
    font-weight: 600;
  }

  input,
  select {
    width: 100%;
    height: 36px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
    color: var(--text-1);
    font-size: 13px;
  }

  input:focus,
  select:focus {
    border-color: var(--primary);
    outline: none;
  }

  input[readonly] {
    color: var(--text-2);
  }

  .ghost-btn,
  .primary-btn,
  .danger-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .ghost-btn {
    height: 34px;
    gap: 7px;
    padding: 0 12px;
    border-color: var(--border);
    border-radius: 8px;
    background: var(--surface);
    color: var(--text-2);
  }

  .primary-btn {
    height: 36px;
    gap: 7px;
    padding: 0 14px;
    border-radius: 8px;
    background: var(--primary);
    color: var(--primary-foreground);
    white-space: nowrap;
  }

  .danger-btn {
    width: 32px;
    height: 32px;
    border-color: var(--border);
    border-radius: 8px;
    background: transparent;
    color: var(--danger);
  }

  .ghost-btn:disabled,
  .primary-btn:disabled,
  .danger-btn:disabled,
  input:disabled,
  select:disabled {
    cursor: not-allowed;
    opacity: .55;
  }

  .readonly-badge,
  .role-pill,
  .status-cell span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
  }

  .readonly-badge {
    padding: 3px 9px;
    background: var(--bg);
    color: var(--text-3);
  }

  .role-pill {
    padding: 3px 8px;
    background: var(--primary-light);
    color: var(--brand-strong);
  }

  .action-msg {
    margin: 0;
    font-size: 13px;
  }

  .action-msg.error {
    color: var(--danger);
  }

  .action-msg.ok {
    color: var(--success);
  }

  .loading,
  .empty-row {
    padding: 28px 0;
    color: var(--text-3);
    font-size: 13px;
    text-align: center;
  }

  .member-list {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
  }

  .list-head,
  .member-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 130px 96px 190px;
    gap: 14px;
  }

  .list-head {
    padding: 10px 14px;
    background: var(--bg);
    color: var(--text-3);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .8px;
    text-transform: uppercase;
  }

  .member-row {
    padding: 12px 14px;
    border-top: 1px solid var(--border);
  }

  .member-main {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 11px;
  }

  .avatar {
    display: grid;
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    place-items: center;
    border-radius: 9px;
    background: var(--primary-light);
    color: var(--brand-strong);
    font-size: 13px;
    font-weight: 800;
  }

  .member-main div {
    min-width: 0;
  }

  .member-main strong,
  .member-main small {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .member-main strong {
    color: var(--text-1);
    font-size: 13.5px;
  }

  .member-main small,
  .muted {
    color: var(--text-3);
    font-size: 12px;
  }

  .role-cell,
  .status-cell,
  .actions-cell {
    display: flex;
    align-items: center;
  }

  .status-cell span {
    padding: 3px 8px;
    background: var(--primary-light);
    color: var(--brand-strong);
  }

  .status-cell span.pending {
    background: var(--seed-soft);
    color: var(--seed);
  }

  .actions-cell {
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  @media (max-width: 860px) {
    .basic-form,
    .invite-form {
      grid-template-columns: 1fr;
    }

    .list-head {
      display: none;
    }

    .member-row {
      grid-template-columns: 1fr;
      gap: 10px;
    }

    .actions-cell {
      justify-content: flex-start;
    }
  }

  @media (max-width: 960px) {
    :is(button, input, select) { min-height: 40px; min-width: 40px; }
    .workspace-settings { padding: 20px 16px; }
    .summary-definitions summary { min-height: 40px; }
    .summary-definitions { overflow-wrap: anywhere; }
    .settings-section { padding: 16px; }
    .page-head, .section-head { flex-wrap: wrap; }
    .member-main strong, .member-main small, .checkout { white-space: normal; overflow-wrap: anywhere; }
    .checkout { max-width: 100%; }
    .checkout :is(button, a) { height: auto; min-height: 40px; white-space: normal; }
  }
</style>
