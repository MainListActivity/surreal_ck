<script lang="ts">
  import { untrack } from "svelte";
  import { officeCatalog } from "$lib/i18n/office";
  import Avatar from "./Avatar.svelte";
  import LazyScreen from "./LazyScreen.svelte";
  import {
    countRiskNotifications,
    watchNotificationInbox,
    type RiskNotification,
  } from "$lib/risk-notifications";
  import {
    type ActivityTab,
    type ChartBar,
    activityWeekdayLabel,
    countWorkbooks,
    loadDailyActivityTrend,
  } from "$lib/activity-panel";
  import { activityFeed } from "$lib/activity-feed.svelte";
  import { activityRelativeTime } from "$lib/activity-feed";
  import { getSurreal, type SurrealConn } from "$lib/surreal";

  let {
    slug,
    onopenrecord,
    onaskai,
  }: {
    slug?: string;
    onopenrecord?: (target: { workbookId: string; sheetId: string; recordId: string }) => void;
    onaskai?: (notification: RiskNotification) => void;
  } = $props();

  let activeTab = $state<ActivityTab>("activity");

  const tabs: ActivityTab[] = ["activity", "overview", "notifications"];
  const copy = $derived($officeCatalog.messages);

  let workbookCount = $state<number | null>(null);
  let trendBars = $state<ChartBar[]>([]);
  let trendReady = $state(false);
  let overviewLoading = $state(false);
  let workbookCountError = $state(false);
  let trendError = $state(false);
  let notificationCount = $state<number | null>(null);
  let notificationLoading = $state(false);
  let notificationError = $state(false);
  let mounted = false;
  let scopeConn: SurrealConn | undefined;
  let readLifetime: AbortController | undefined;
  let countRefreshQueued = false;
  let stopNotificationLive: (() => void) | null = null;

  const maxBarValue = $derived(Math.max(...trendBars.map((b) => b.value), 1));

  $effect(() => {
    void slug; // A different displayed workspace must never retain this scope's figures.
    return untrack(() => {
      mounted = true;
      readLifetime = new AbortController();
      workbookCount = null;
      trendBars = [];
      trendReady = false;
      overviewLoading = false;
      workbookCountError = false;
      trendError = false;
      notificationCount = null;
      notificationLoading = false;
      notificationError = false;
      countRefreshQueued = false;
      void activityFeed.start();
      try {
        scopeConn = getSurreal();
        void refreshNotificationCount();
        stopNotificationLive = watchNotificationInbox(scopeConn, () => void refreshNotificationCount(true));
      } catch {
        notificationError = true;
        workbookCountError = true;
        trendError = true;
      }
      if (activeTab === "overview") void loadOverview();

      return () => {
        mounted = false;
        readLifetime?.abort();
        readLifetime = undefined;
        scopeConn = undefined;
        countRefreshQueued = false;
        activityFeed.stop();
        stopNotificationLive?.();
        stopNotificationLive = null;
      };
    });
  });

  function currentRead(lifetime: AbortController) {
    if (!mounted || readLifetime !== lifetime || lifetime.signal.aborted) return false;
    try { return getSurreal() === scopeConn; } catch { return false; }
  }

  // If an ordinary connection was not yet available at first mount, a
  // click may retry its existing read. It does not create or select a workspace.
  function recoverInitialReadConnection() {
    if (scopeConn || !mounted) return;
    try {
      scopeConn = getSurreal();
      if (!stopNotificationLive) stopNotificationLive = watchNotificationInbox(scopeConn, () => void refreshNotificationCount(true));
    } catch { /* an unavailable connection remains unverified */ }
  }

  function readSignal(lifetime: AbortController) {
    return AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]);
  }

  async function refreshNotificationCount(fromLive = false) {
    recoverInitialReadConnection();
    const lifetime = readLifetime;
    if (!lifetime || !currentRead(lifetime) || !scopeConn) return;
    if (notificationLoading) {
      if (fromLive) countRefreshQueued = true;
      return;
    }
    notificationLoading = true;
    try {
      const count = await countRiskNotifications(scopeConn, readSignal(lifetime));
      if (currentRead(lifetime)) { notificationCount = count; notificationError = false; }
    } catch {
      if (currentRead(lifetime)) notificationError = true;
    } finally {
      if (currentRead(lifetime)) {
        notificationLoading = false;
        if (countRefreshQueued) {
          countRefreshQueued = false;
          void refreshNotificationCount();
        }
      }
    }
  }

  async function loadOverview() {
    recoverInitialReadConnection();
    const lifetime = readLifetime;
    const conn = scopeConn;
    if (!lifetime || !conn || !currentRead(lifetime) || overviewLoading
      || (workbookCount !== null && trendReady && !workbookCountError && !trendError)) return;
    overviewLoading = true;
    const signal = readSignal(lifetime);
    try {
      if (workbookCount === null || workbookCountError) {
        try {
          const count = await countWorkbooks(conn, signal);
          if (currentRead(lifetime)) { workbookCount = count; workbookCountError = false; }
        } catch {
          if (currentRead(lifetime)) workbookCountError = true;
        }
      }
      if (currentRead(lifetime) && (!trendReady || trendError)) {
        try {
          const bars = await loadDailyActivityTrend(conn, 7, new Date(), signal);
          if (currentRead(lifetime)) { trendBars = bars; trendReady = true; trendError = false; }
        } catch {
          if (currentRead(lifetime)) trendError = true;
        }
      }
    } finally {
      if (currentRead(lifetime)) overviewLoading = false;
    }
  }

  function handleTabClick(tab: ActivityTab) {
    activeTab = tab;
    if (tab === "overview") loadOverview();
  }
</script>

<aside class="activity-panel" aria-label={copy.activityPanel.label}>
  <div class="panel-tabs" role="tablist">
    {#each tabs as tab}
      <button
        role="tab"
        aria-selected={activeTab === tab}
        class="panel-tab"
        class:active={activeTab === tab}
        onclick={() => handleTabClick(tab)}
      >
        {copy.activityTabs[tab]}
        {#if tab === "notifications"}
          {#if notificationError}
            <span class="notification-unknown" aria-label={copy.activityPanel.notificationsUnknown} title={copy.activityPanel.notificationsUnknown}>?</span>
          {:else if notificationCount !== null && notificationCount > 0}
            <span class="notification-dot" aria-label={copy.notificationCount(notificationCount)}></span>
          {/if}
        {/if}
      </button>
    {/each}
  </div>

  <div class="panel-body" role="tabpanel">
    {#if activeTab === "activity"}
      {#if activityFeed.failed}
        <div class="feed-state" role="alert">
          <span>{copy.activityPanel.loadFailed}</span>
          {#if activityFeed.items.length > 0}<span>{copy.activityPanel.lastKnown}</span>{/if}
          <button type="button" disabled={activityFeed.loading} onclick={() => void activityFeed.retryRead()}>{copy.retry}</button>
        </div>
      {/if}
      {#if activityFeed.loading && activityFeed.items.length === 0}
        <div class="feed-state">{copy.activityPanel.loading}</div>
      {:else if activityFeed.items.length === 0}
        {#if !activityFeed.failed}<div class="feed-state">{copy.activityPanel.empty}</div>{/if}
      {:else}
        {#each activityFeed.items as item (item.id)}
          {@const actor = activityFeed.actorName(item)}
          <div class="activity-item" role="article">
            <Avatar name={actor} size={26} />
            <div class="activity-content">
              <div class="activity-text">
                <strong>{actor}</strong>{" "}{item.action}
              </div>
              <div class="activity-time">{activityRelativeTime(item)}</div>
            </div>
          </div>
        {/each}
      {/if}
    {:else if activeTab === "overview"}
      <div class="insight-card">
        <div class="insight-card-header">
          <span class="insight-card-title">{copy.activityPanel.workbookCount}</span>
        </div>
        <div class="insight-stat" aria-label={copy.activityPanel.workbookCount}>
          {#if workbookCountError}
            {#if workbookCount !== null}<span>{workbookCount} · {copy.activityPanel.lastKnownShort}</span>
            {:else}<span>{copy.activityPanel.unverified}</span>{/if}
          {:else if workbookCount === null}
            <span class="loading">…</span>
          {:else}
            {workbookCount}
          {/if}
        </div>
        <div class="insight-card-header" style="margin-top: 16px;">
          <span class="insight-card-title">{copy.activityPanel.recentActivity}</span>
        </div>
        {#if trendError}
          <span class="feed-state">{trendReady ? copy.activityPanel.lastKnownShort : copy.activityPanel.unverified}</span>
        {/if}
        {#if !trendReady && overviewLoading}
          <span class="loading">…</span>
        {:else if trendReady}
        <div class="insight-mini-chart" aria-label={copy.activityPanel.trend} aria-hidden="true">
          {#each trendBars as bar}
            <div
              class="mini-bar"
              style={`height:${Math.round((bar.value / maxBarValue) * 100)}%`}
              title={`${activityWeekdayLabel(bar.date, $officeCatalog.language, "tooltip")}: ${bar.value}`}
            ></div>
          {/each}
        </div>
        <div class="chart-labels" aria-hidden="true">
          {#each trendBars as bar}
            <span>{activityWeekdayLabel(bar.date, $officeCatalog.language, "axis")}</span>
          {/each}
        </div>
        {/if}
        {#if workbookCountError || trendError}
          <div class="feed-state" role="alert">
            <span>{copy.activityPanel.loadFailed}</span>
            <button type="button" disabled={overviewLoading} onclick={() => void loadOverview()}>{copy.retry}</button>
          </div>
        {/if}
      </div>
    {:else if activeTab === "notifications"}
      {#if notificationError}
        <div class="feed-state" role="alert">
          <span>{copy.activityPanel.notificationsUnknown}</span>
          {#if notificationCount !== null}
            <span>{copy.activityPanel.lastKnownShort}: {copy.notificationCount(notificationCount)}</span>
          {/if}
          <button type="button" disabled={notificationLoading} onclick={() => void refreshNotificationCount()}>{copy.retry}</button>
        </div>
      {/if}
      <LazyScreen load={() => import("./RiskNotificationInbox.svelte")}>
        {#snippet children(RiskNotificationInbox)}
          <RiskNotificationInbox {slug} {onopenrecord} {onaskai} />
        {/snippet}
      </LazyScreen>
    {/if}
  </div>
</aside>

<style>
  .activity-panel {
    display: flex;
    width: 280px;
    height: 100vh;
    flex-shrink: 0;
    flex-direction: column;
    overflow: hidden;
    border-left: 1px solid var(--border);
    background: var(--surface);
  }

  /* tab bar — prototype style: tabs sit in a row with padding, active gets elevated bg */
  .panel-tabs {
    display: flex;
    gap: 4px;
    padding: 10px 12px 8px;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .notification-unknown { color: var(--text-3); font-weight: 600; }
  .feed-state button {
    border: 1px solid var(--border);
    border-radius: 5px;
    color: var(--text-1);
    background: var(--surface);
    padding: 4px 8px;
    margin: 4px;
    cursor: pointer;
  }
  .feed-state button:disabled { opacity: .55; cursor: default; }

  .panel-tab {
    flex: 1 0 auto;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    padding: 5px 4px;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-3);
    cursor: pointer;
    border: none;
    background: none;
    border-radius: 6px;
    transition: background 0.12s, color 0.12s;
    white-space: nowrap;
  }

  .notification-dot { flex: 0 0 6px; height: 6px; border-radius: 999px; background: var(--error); }

  .panel-tab:hover:not(.active) {
    background: var(--soft);
    color: var(--text-2);
  }

  .panel-tab.active {
    background: var(--soft);
    color: var(--text-1);
    font-weight: 600;
  }

  /* scrollable body */
  .panel-body {
    flex: 1;
    overflow-y: auto;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    scrollbar-width: thin;
    scrollbar-color: var(--border) transparent;
  }

  /* activity feed loading / empty state */
  .feed-state {
    padding: 32px 12px;
    font-size: 12px;
    color: var(--text-3);
    text-align: center;
  }

  /* activity feed items — hover card style matching prototype */
  .activity-item {
    display: flex;
    gap: 9px;
    padding: 8px;
    border-radius: 6px;
    cursor: pointer;
    transition: background 0.1s;
  }

  .activity-item:hover {
    background: var(--soft);
  }

  .activity-content {
    flex: 1;
    min-width: 0;
  }

  .activity-text {
    font-size: 12px;
    color: var(--text-2);
    line-height: 1.45;
    margin-bottom: 2px;
    word-break: break-all;
  }

  .activity-text strong {
    color: var(--text-1);
    font-weight: 600;
  }

  .activity-time {
    font-size: 11px;
    color: var(--text-3);
  }

  /* overview: insight card */
  .insight-card {
    background: var(--soft);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
  }

  .insight-card-header {
    display: flex;
    align-items: center;
    margin-bottom: 6px;
  }

  .insight-card-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-2);
  }

  .insight-stat {
    font-size: 28px;
    font-weight: 700;
    color: var(--text-1);
    letter-spacing: -0.5px;
    margin-bottom: 4px;
    font-variant-numeric: tabular-nums;
  }

  .loading {
    font-size: 20px;
    color: var(--text-3);
  }

  .insight-mini-chart {
    height: 48px;
    display: flex;
    align-items: flex-end;
    gap: 3px;
    margin-top: 8px;
  }

  .mini-bar {
    flex: 1;
    background: var(--primary);
    opacity: 0.45;
    border-radius: 2px 2px 0 0;
    min-height: 3px;
    transition: opacity 0.15s;
  }

  .mini-bar:hover {
    opacity: 0.85;
  }

  .chart-labels {
    display: flex;
    gap: 3px;
    margin-top: 4px;
  }

  .chart-labels span {
    flex: 1;
    font-size: 11px;
    color: var(--text-3);
    text-align: center;
  }


  @media (max-width: 960px) {
    .panel-tab { min-height: 40px; }
    .panel-tabs { flex-wrap: wrap; }
  }
</style>
