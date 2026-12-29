<script lang="ts">
  import { officeCatalog, officeError, officeNotificationTitle, officeRiskValue, officeTime } from "../lib/i18n/office";
  import { untrack } from "svelte";
  import { Bell, Check, ExternalLink, MessageCircleQuestion, Sparkles, X } from "@lucide/svelte";
  import { getSurreal, type SurrealConn } from "$lib/surreal";
  import { workspacePath } from "$lib/route";
  import OfficeDdlCard from "./OfficeDdlCard.svelte";
  import {
    loadClaimsReminderSettings,
    loadRiskNotifications,
    resolveOfficeRequest,
    resolveRiskNotification,
    resolveRiskNotificationTarget,
    setClaimsReminderEnabled,
    wakeOfficeRequest,
    watchNotificationInbox,
    type ClaimsReminderSetting,
    type OfficeRequestAction,
    type RiskNotification,
  } from "$lib/risk-notifications";

  let {
    slug,
    onopenrecord,
    onaskai,
  }: {
    slug?: string;
    onopenrecord?: (target: { workbookId: string; sheetId: string; recordId: string }) => void;
    onaskai?: (notification: RiskNotification) => void;
  } = $props();

  let notifications = $state<RiskNotification[]>([]);
  let settings = $state<ClaimsReminderSetting[]>([]);
  let loading = $state(true);
  let error = $state(false);
  let settingsError = $state(false);
  let settingsLoading = $state(false);
  let settingsReady = $state(false);
  let notificationsReady = $state(false);
  let mounted = false;
  let ambientConn: SurrealConn | undefined;
  let readLifetime: AbortController | undefined;
  let pendingLoad = false;
  let queuedLoad = false;
  let queuedSettings = false;
  let queuedWait: Promise<void> | null = null;
  let finishQueued: (() => void) | null = null;
  let listGeneration = 0;
  let settingsGeneration = 0;
  let expanded = $state<string | null>(null);
  let unsubscribe: (() => void) | null = null;
  /** 每条请求的操作草稿与提交状态——提交中/唤醒失败要如实呈现，不假成功。 */
  let drafts = $state<Record<string, string>>({});
  let busy = $state<Record<string, boolean>>({});
  let wakeErrors = $state<Record<string, string>>({});

  async function load(includeSettings = false) {
    const lifetime = readLifetime;
    const conn = ambientConn;
    if (!mounted || !lifetime || !conn) return;
    try { if (getSurreal() !== conn) return; } catch { return; }
    if (pendingLoad) {
      // LIVE may deliver multiple changes during a read. At most one
      // follow-up ordinary read is necessary for the whole burst.
      queuedLoad = true;
      queuedSettings ||= includeSettings;
      queuedWait ??= new Promise<void>(resolve => { finishQueued = resolve; });
      return queuedWait;
    }
    pendingLoad = true;
    const listAttempt = ++listGeneration;
    const settingsAttempt = includeSettings ? ++settingsGeneration : settingsGeneration;
    const current = () => {
      if (!mounted || readLifetime !== lifetime || lifetime.signal.aborted) return false;
      try { return getSurreal() === conn; } catch { return false; }
    };
    const currentList = () => current() && listGeneration === listAttempt;
    const currentSettings = () => includeSettings && current() && settingsGeneration === settingsAttempt;
    loading = true;
    if (includeSettings) settingsLoading = true;
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]);
      const listRead = loadRiskNotifications(conn, signal).then(rows => {
        if (currentList()) { notifications = rows; notificationsReady = true; error = false; }
      }).catch(() => {
        if (currentList()) error = true;
      }).finally(() => { if (currentList()) loading = false; });
      const settingsRead = includeSettings ? loadClaimsReminderSettings(conn, signal) : undefined;
      const settingsOutcome = settingsRead?.then(reminders => {
        if (currentSettings()) { settings = reminders; settingsReady = true; settingsError = false; }
      }).catch(() => {
        if (currentSettings()) settingsError = true;
      }).finally(() => { if (currentSettings()) settingsLoading = false; });
      await Promise.all([listRead, settingsOutcome]);
    } finally {
      if (current()) {
        pendingLoad = false;
        if (queuedLoad) {
          const settingsNeeded = queuedSettings;
          const finish = finishQueued;
          queuedLoad = queuedSettings = false;
          queuedWait = finishQueued = null;
          void load(settingsNeeded).then(() => finish?.(), () => finish?.());
        }
      }
    }
  }

  async function retryRead() {
    if (pendingLoad || loading || settingsLoading) return;
    if (!ambientConn) {
      try {
        ambientConn = getSurreal();
        if (!unsubscribe) unsubscribe = watchNotificationInbox(getSurreal(), () => void load());
      } catch { return; }
    }
    await load(!settingsReady || settingsError);
  }

  $effect(() => {
    void slug; // A new workspace never inherits an earlier inbox snapshot.
    return untrack(() => {
      mounted = true;
      readLifetime = new AbortController();
      notifications = [];
      settings = [];
      notificationsReady = settingsReady = false;
      error = settingsError = false;
      loading = true;
      settingsLoading = false;
      pendingLoad = queuedLoad = queuedSettings = false;
      expanded = null;
      drafts = {};
      busy = {};
      wakeErrors = {};
      try {
        ambientConn = getSurreal();
        void load(true);
        unsubscribe = watchNotificationInbox(getSurreal(), () => void load());
      } catch {
        loading = false;
        error = settingsError = true;
      }
      return () => {
        mounted = false;
        readLifetime?.abort();
        readLifetime = undefined;
        ambientConn = undefined;
        finishQueued?.();
        queuedWait = finishQueued = null;
        listGeneration += 1;
        settingsGeneration += 1;
        unsubscribe?.();
        unsubscribe = null;
      };
    });
  });

  async function toggleSetting(setting: ClaimsReminderSetting) {
    await setClaimsReminderEnabled(getSurreal(), setting.workbookId, !setting.enabled);
    settings = settings.map((item) => item.workbookId === setting.workbookId
      ? { ...item, enabled: !item.enabled }
      : item);
  }

  async function openRecord(notification: RiskNotification) {
    const target = await resolveRiskNotificationTarget(getSurreal(), {
      workbookId: notification.workbookId,
      recordId: notification.recordId,
    });
    if (target) onopenrecord?.(target);
  }

  async function markResolved(notification: RiskNotification) {
    const resolution = window.prompt(copy.enterResolution);
    if (!resolution?.trim()) return;
    await resolveRiskNotification(getSurreal(), notification.id, resolution);
    notifications = notifications.filter((item) => item.id !== notification.id);
  }

  function requestLabel(action: OfficeRequestAction | null): string {
    return action ? copy[action] : copy.handled;
  }

  function requestResolution(action: OfficeRequestAction | null, resolution: string): string {
    if (!resolution) return requestLabel(action);
    return action === "answered" || action === "rejected"
      ? copy.withDetail(requestLabel(action), resolution)
      : action === "cancelled" ? copy.cancelled : resolution;
  }

  /** 唤醒投递：失败如实抛出，调用方决定是否呈现重试入口。 */
  async function retryWake(notification: RiskNotification) {
    try {
      if (slug) await wakeOfficeRequest(slug, notification.id);
      wakeErrors = { ...wakeErrors, [notification.id]: "" };
    } catch (cause) {
      // 终态已落库，仅唤醒未送达——reconcile 会补投；同时保留人工重试入口。
      wakeErrors = { ...wakeErrors, [notification.id]: officeError($officeCatalog.language, copy.wakeFailed, cause) };
    }
  }

  /**
   * 终态先落库，再唤醒请求员工。唤醒失败不吞错：resolution 已持久化，
   * 用户可点重试（同幂等键收敛，不会产生第二次后续执行）。
   */
  async function submitRequestResolution(notification: RiskNotification, action: OfficeRequestAction) {
    if (busy[notification.id]) return;
    const text = (drafts[notification.id] ?? "").trim();
    if (action === "answered" && !text) {
      wakeErrors = { ...wakeErrors, [notification.id]: copy.answerRequired };
      return;
    }
    busy = { ...busy, [notification.id]: true };
    wakeErrors = { ...wakeErrors, [notification.id]: "" };
    try {
      const outcome = await resolveOfficeRequest(getSurreal(), notification.id, { action, text });
      if (outcome.status === "not-visible") {
        wakeErrors = { ...wakeErrors, [notification.id]: copy.notificationNotVisible };
        return;
      }
      await retryWake(notification);
      await load();
    } catch (cause) {
      wakeErrors = { ...wakeErrors, [notification.id]: officeError($officeCatalog.language, copy.submitFailed, cause) };
    } finally {
      busy = { ...busy, [notification.id]: false };
    }
  }

  function formatTime(value: string): string {
    return officeTime(value, $officeCatalog.language);
  }

  const copy = $derived($officeCatalog.messages);
</script>

<div class="inbox">
  {#if settings.length > 0}
    <section class="settings" aria-label={copy.reminderSettings}>
      <strong>{copy.dailyCheck}</strong>
      {#each settings as setting (setting.workbookId)}
        <label>
          <span title={setting.workbookName}>{setting.workbookName}</span>
          <input
            type="checkbox"
            checked={setting.enabled}
            onchange={() => void toggleSetting(setting)}
          />
        </label>
      {/each}
    </section>
  {/if}

  {#if error || settingsError}
    <div class="state error" role="alert">
      {#if error}<span>{copy.inboxLoadFailed}</span>{/if}
      {#if settingsError}<span>{copy.reminderSettingsLoadFailed}</span>{/if}
      {#if (error && notificationsReady) || (settingsError && settingsReady)}<span>{copy.activityPanel.lastKnown}</span>{/if}
      <button type="button" disabled={loading || settingsLoading} onclick={() => void retryRead()}>{copy.retry}</button>
    </div>
  {/if}
  {#if loading && notifications.length === 0}
    <div class="state">{copy.loadingNotifications}</div>
  {:else if notifications.length === 0}
    {#if notificationsReady && !error}
      <div class="state"><Bell size={20} /><span>{copy.noRiskNotifications}</span></div>
    {/if}
  {:else}
    {#each notifications as notification (notification.id)}
      {#if notification.purpose === "office-request"}
        <article class="request" class:resolved={!!notification.resolvedAt}>
          <button class="summary" onclick={() => (expanded = expanded === notification.id ? null : notification.id)}>
            <span class="severity request-icon" aria-hidden="true"><MessageCircleQuestion size={12} /></span>
            <span>
              <strong>{officeNotificationTitle(notification, copy) || copy.riskNotification}</strong>
              <small>{notification.fromEmployee ? copy.fromEmployee(notification.fromEmployee) : copy.fromVirtualEmployee}</small>
            </span>
            {#if notification.resolvedAt}
              <span class="badge">{requestLabel(notification.answerAction)}</span>
            {:else}
              <span class="badge pending">{copy.pending}</span>
            {/if}
          </button>
          {#if expanded === notification.id}
            <div class="detail">
              {#if notification.questionType !== "ddl" || !notification.ddlIntent}<p>{notification.body}</p>{/if}
              {#if notification.questionType === "ddl" && notification.ddlIntent}
                <OfficeDdlCard {slug} id={notification.ddlIntent} onresolved={async () => { await retryWake(notification); await load(); }} />
                {#if wakeErrors[notification.id]}
                  <p class="request-error" role="alert">{wakeErrors[notification.id]}</p>
                  <button onclick={() => void retryWake(notification)}>{copy.retryWake}</button>
                {/if}
              {:else if notification.resolvedAt}
                <dl>
                  <div><dt>{copy.resolution}</dt><dd>{requestResolution(notification.answerAction, notification.answerAction ? notification.answerText : notification.resolution)}</dd></div>
                  <div><dt>{copy.resolvedAt}</dt><dd>{formatTime(notification.resolvedAt)}</dd></div>
                  {#if notification.taskId}<div><dt>{copy.relatedTask}</dt><dd>{notification.taskId}</dd></div>{/if}
                </dl>
                {#if wakeErrors[notification.id]}
                  <p class="request-error" role="alert">{wakeErrors[notification.id]}</p>
                  <div class="actions">
                    <button
                      disabled={!!busy[notification.id]}
                      onclick={() => void retryWake(notification)}
                    >{copy.retryWake}</button>
                  </div>
                {/if}
              {:else}
                {#if notification.questionType === "choice" && notification.options.length > 0}
                  <div class="options" role="group" aria-label={copy.choices}>
                    {#each notification.options as option (option)}
                      <button
                        class="option"
                        class:selected={drafts[notification.id] === option}
                        onclick={() => (drafts = { ...drafts, [notification.id]: option })}
                      >{option}</button>
                    {/each}
                  </div>
                {/if}
                <textarea
                  rows="2"
                  placeholder={notification.questionType === "choice" ? copy.chooseOrExplain : copy.enterAnswer}
                  value={drafts[notification.id] ?? ""}
                  oninput={(e) => (drafts = { ...drafts, [notification.id]: e.currentTarget.value })}
                ></textarea>
                {#if wakeErrors[notification.id]}
                  <p class="request-error" role="alert">{wakeErrors[notification.id]}</p>
                {/if}
                <div class="actions">
                  <button
                    disabled={!!busy[notification.id]}
                    onclick={() => void submitRequestResolution(notification, "answered")}
                  ><Check size={12} />{copy.submitAnswer}</button>
                  <button
                    disabled={!!busy[notification.id]}
                    onclick={() => void submitRequestResolution(notification, "rejected")}
                  ><X size={12} />{copy.reject}</button>
                  <button
                    disabled={!!busy[notification.id]}
                    onclick={() => void submitRequestResolution(notification, "cancelled")}
                  >{copy.cancelRequest}</button>
                </div>
              {/if}
            </div>
          {/if}
        </article>
      {:else}
        <article class:urgent={notification.severity === "urgent"}>
          <button class="summary" onclick={() => (expanded = expanded === notification.id ? null : notification.id)}>
            <span class="severity" aria-hidden="true"></span>
            <span><strong>{officeNotificationTitle(notification, copy) || copy.riskNotification}</strong><small>{notification.workbookName || copy.unnamedWorkbook}</small></span>
          </button>
          {#if expanded === notification.id}
            <div class="detail">
              {#if $officeCatalog.language === "zh" || !notification.riskType}<p>{notification.body}</p>{/if}
              <dl>
                {#each Object.entries(notification.matchedFields) as [key, value]}
                  <div><dt>{key}</dt><dd>{officeRiskValue(key, value, copy, $officeCatalog.language)}</dd></div>
                {/each}
                <div><dt>{copy.matchedRule}</dt><dd>{$officeCatalog.language === "en" && notification.riskType ? copy.riskRules[notification.riskType] : notification.rule}</dd></div>
                <div><dt>{copy.checkedAt}</dt><dd>{formatTime(notification.checkedAt)}</dd></div>
              </dl>
              <div class="actions">
                {#if notification.riskType === "statutory-deadline" && slug}
                  <a href={workspacePath(slug, "case")}><ExternalLink size={12} />{copy.viewDeadlines}</a>
                {:else}
                  <button onclick={() => void openRecord(notification)}><ExternalLink size={12} />{copy.openRecord}</button>
                {/if}
                <button onclick={() => onaskai?.(notification)}><Sparkles size={12} />{copy.askJiji}</button>
                <button onclick={() => void markResolved(notification)}><Check size={12} />{copy.handled}</button>
              </div>
            </div>
          {/if}
        </article>
      {/if}
    {/each}
  {/if}
</div>

<style>
  .inbox { display: flex; flex-direction: column; gap: 8px; }
  .settings { display: flex; flex-direction: column; gap: 6px; padding: 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--soft); font-size: 11px; }
  .settings label { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--text-2); }
  .settings label span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .state { display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 28px 8px; color: var(--text-3); font-size: 12px; text-align: center; }
  .state.error { color: var(--error); }
  article { overflow: hidden; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); }
  article.urgent { border-color: color-mix(in srgb, var(--error) 45%, var(--border)); }
  article.request { border-color: color-mix(in srgb, var(--primary) 35%, var(--border)); }
  article.request.resolved { opacity: 0.75; }
  .summary { display: grid; width: 100%; grid-template-columns: 4px 1fr auto; gap: 8px; padding: 9px; border: 0; background: transparent; color: var(--text-1); text-align: left; cursor: pointer; align-items: center; }
  .summary .severity { border-radius: 99px; background: var(--warning); }
  .urgent .summary .severity { background: var(--error); }
  .summary .severity.request-icon { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; background: var(--primary); color: #fff; }
  .summary span:nth-child(2) { display: flex; min-width: 0; flex-direction: column; gap: 2px; }
  .summary strong { font-size: 12px; }
  .summary small { overflow: hidden; color: var(--text-3); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
  .badge { padding: 2px 6px; border-radius: 99px; background: var(--soft); color: var(--text-3); font-size: 11px; white-space: nowrap; }
  .badge.pending { color: var(--primary); }
  .detail { padding: 0 10px 10px 22px; color: var(--text-2); font-size: 11px; }
  .detail p { margin: 0 0 8px; line-height: 1.5; }
  dl { display: flex; flex-direction: column; gap: 4px; margin: 0 0 9px; }
  dl div { display: grid; grid-template-columns: 58px 1fr; gap: 6px; }
  dt { color: var(--text-3); }
  dd { margin: 0; overflow-wrap: anywhere; }
  textarea { width: 100%; box-sizing: border-box; margin: 0 0 6px; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text-1); font-size: 11px; font-family: inherit; resize: vertical; }
  .options { display: flex; flex-wrap: wrap; gap: 4px; margin: 0 0 6px; }
  .option { padding: 3px 8px; border: 1px solid var(--border); border-radius: 99px; background: var(--surface); color: var(--text-2); font-size: 11px; cursor: pointer; }
  .option.selected { border-color: var(--primary); color: var(--primary); }
  .request-error { margin: 0 0 6px; color: var(--error); font-size: 11px; }
  .actions { display: flex; flex-wrap: wrap; gap: 5px; }
  .actions button, .actions a { display: inline-flex; align-items: center; gap: 3px; padding: 4px 6px; border: 1px solid var(--border); border-radius: 5px; background: var(--surface); color: var(--text-2); font-size: 11px; cursor: pointer; text-decoration: none; }
  .actions button:disabled { opacity: 0.5; cursor: default; }
</style>
