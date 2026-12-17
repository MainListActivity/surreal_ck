<script lang="ts">
  import { onDestroy, onMount } from "svelte";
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
  import { getSurreal } from "$lib/surreal";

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
  let notificationCount = $state(0);
  let stopNotificationLive: (() => void) | null = null;

  const maxBarValue = $derived(Math.max(...trendBars.map((b) => b.value), 1));

  onMount(() => {
    void activityFeed.start();
    void refreshNotificationCount();
    stopNotificationLive = watchNotificationInbox(getSurreal(), () => void refreshNotificationCount());
    if (activeTab === "overview") loadOverview();
  });

  onDestroy(() => {
    activityFeed.stop();
    stopNotificationLive?.();
  });

  async function refreshNotificationCount() {
    try {
      notificationCount = await countRiskNotifications(getSurreal());
    } catch {
      notificationCount = 0;
    }
  }

  async function loadOverview() {
    if (workbookCount !== null) return;
    const conn = getSurreal();
    try {
      workbookCount = await countWorkbooks(conn);
    } catch {
      workbookCount = 0;
    }
    try {
      trendBars = await loadDailyActivityTrend(conn);
    } catch {
      trendBars = [];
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
        {#if tab === "notifications" && notificationCount > 0}
          <span class="notification-dot" aria-label={copy.notificationCount(notificationCount)}></span>
        {/if}
      </button>
    {/each}
  </div>

  <div class="panel-body" role="tabpanel">
    {#if activeTab === "activity"}
      {#if activityFeed.loading && activityFeed.items.length === 0}
        <div class="feed-state">{copy.activityPanel.loading}</div>
      {:else if activityFeed.items.length === 0}
        <div class="feed-state">{copy.activityPanel.empty}</div>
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
          {#if workbookCount === null}
            <span class="loading">…</span>
          {:else}
            {workbookCount}
          {/if}
        </div>
        <div class="insight-card-header" style="margin-top: 16px;">
          <span class="insight-card-title">{copy.activityPanel.recentActivity}</span>
        </div>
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
      </div>
    {:else if activeTab === "notifications"}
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
