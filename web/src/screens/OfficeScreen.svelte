<script lang="ts">
  import { WORKBOOK_WRITE_ARCHIVED, WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
  import { writeIssueText } from "../lib/write-issue";
  import {
    officeActivityTitle, officeCatalog, officeError, officeGeneratedText, officeMemberName,
    officeNotificationBody, officeNotificationTitle, officeResolution, officeTaskResult, officeTime,
  } from "../lib/i18n/office";
  import { localeTag } from "../lib/i18n/locale";
  import { onDestroy } from "svelte";
  import {
    Activity,
    CircleAlert,
    Check,
    Inbox,
    Pause,
    Play,
    RefreshCw,
    UserMinus,
    Users,
  } from "@lucide/svelte";
  import RiskNotificationInbox from "../components/RiskNotificationInbox.svelte";
  import OfficeOnboardingPanel from "../components/OfficeOnboardingPanel.svelte";
  import { getSurreal } from "../lib/surreal";
  import { api } from "../lib/api";
  import { officeApiFrom, retryOfficeTask } from "../lib/office-onboarding";
  import {
    openOfficeRuntime,
    type OfficeDataRuntime,
    type OfficeLifecycleAction,
    type OfficeSnapshot,
  } from "../lib/office-runtime";
  import { createOfficeLifecycleClient } from "../lib/office-lifecycle";
  import { canWriteSharedStructure } from "../lib/permissions.svelte";
  import { isWorkspaceWriteLocked } from "../lib/workspace-store.svelte";
  import type { OfficeEmployee } from "../lib/office-data";

  // 办公室页面（VO04）：花名册 + 活动流 + 任务/报告钻取 + 现有通知收件箱。
  // 数据全部来自 OfficeDataRuntime（深模块）；本组件只消费 snapshot 与动作入口，
  // 快照/LIVE 竞态、重连、workspace 切换清理都封装在 runtime 内。
  let { slug }: { slug: string } = $props();

  let snap = $state<OfficeSnapshot | null>(null);
  let openError = $state<string | null>(null);
  let actionError = $state<{ key: "lifecycleFailed" | "resolveFailed" | "retryTaskFailed"; detail: string } | null>(null);
  let selectedId = $state<string | null>(null);
  let busyKey = $state<string | null>(null);
  let runtime: OfficeDataRuntime | null = null;
  const officeApi = officeApiFrom(api);

  const isAdmin = $derived(canWriteSharedStructure());
  const selected = $derived(
    snap?.activity.find((item) => item.id === selectedId) ?? null,
  );
  const virtualEmployees = $derived(snap?.employees.filter((member) => member.isVirtual) ?? []);
  const humanMembers = $derived(snap?.employees.filter((member) => !member.isVirtual) ?? []);
  const pendingNotifications = $derived(snap?.notifications.filter((item) => !item.resolvedAt) ?? []);
  const analystId = $derived(
    virtualEmployees.find((member) => member.roleKey === "data-analyst")?.id ?? null,
  );

  // slug 变化（workspace 切换）或组件卸载时，cleanup 幂等关闭旧 runtime：
  // 旧 database 的迟到事件从此被丢弃，新 workspace 建立全新订阅。
  $effect(() => {
    const targetSlug = slug;
    const lifetime = new AbortController();
    let disposed = false;
    let local: OfficeDataRuntime | null = null;
    openError = null;
    actionError = null;
    selectedId = null;
    snap = null;
    void (async () => {
      try {
        const created = await openOfficeRuntime({
          conn: getSurreal(),
          slug: targetSlug,
          signal: lifetime.signal,
          lifecycle: createOfficeLifecycleClient(),
          onChange: (next) => {
            if (!disposed) snap = next;
          },
        });
        if (disposed) {
          await created.close();
          return;
        }
        local = created;
        runtime = created;
        snap = created.snapshot;
      } catch (cause) {
        if (!disposed) openError = cause instanceof Error ? cause.message : String(cause);
      }
    })();
    return () => {
      disposed = true;
      lifetime.abort();
      runtime = null;
      void local?.close();
    };
  });

  onDestroy(() => {
    // $effect cleanup 是主清理路径；这里兜底组件销毁时 effect 未运行完成的场景。
    void runtime?.close();
    runtime = null;
  });

  function nameOf(id: string | null): string {
    if (!id) return copy.unknown;
    const member = snap?.employees.find((candidate) => candidate.id === id);
    return member ? officeMemberName(member, copy) : id;
  }

  function formatTime(value: string | null): string {
    return officeTime(value, $officeCatalog.language);
  }

  /** 能力提示：只有管理员看到动作按钮；规则由后端生命周期权威执行。 */
  function availableActions(employee: OfficeEmployee): OfficeLifecycleAction[] {
    if (!isAdmin) return [];
    switch (employee.status) {
      case "active":
        return ["pause", "retire"];
      case "paused":
        return ["resume", "retire"];
      case "provisioning":
        return ["retire"];
      default:
        return [];
    }
  }

  async function runLifecycle(employee: OfficeEmployee, action: OfficeLifecycleAction) {
    if (!runtime) return;
    if (action === "retire"
      && !window.confirm(copy.retireConfirm(officeMemberName(employee, copy)))) {
      return;
    }
    busyKey = `${employee.id}:${action}`;
    actionError = null;
    const outcome = await runtime.lifecycleAction(employee.id, action);
    busyKey = null;
    if (!outcome.ok) actionError = { key: "lifecycleFailed", detail: outcome.message };
  }

  async function resolveSelectedNotification(id: string) {
    if (!runtime) return;
    const resolution = window.prompt(copy.resolutionPrompt);
    if (!resolution?.trim()) return;
    busyKey = `notify:${id}`;
    actionError = null;
    const outcome = await runtime.resolveNotification(id, resolution);
    busyKey = null;
    if (!outcome.ok) actionError = { key: "resolveFailed", detail: outcome.message };
  }

  async function retryFailedTask(taskId: string) {
    busyKey = `retry:${taskId}`;
    actionError = null;
    try {
      const outcome = await retryOfficeTask(officeApi, slug, taskId);
      if (!outcome.ok) {
        actionError = { key: "retryTaskFailed", detail: outcome.message ?? "" };
      } else {
        void runtime?.refresh();
      }
    } finally {
      busyKey = null;
    }
  }

  function retry() {
    void runtime?.refresh();
  }

  const copy = $derived($officeCatalog.messages);
</script>

<div class="office-screen" lang={localeTag($officeCatalog.language)}>
  <header class="office-header">
    <div class="office-title">
      <Users size={18} />
      <h2>{copy.title}</h2>
      {#if snap?.meta?.goal}
        <span class="office-goal" title={snap.meta.goal}>{snap.meta.goal}</span>
      {/if}
    </div>
    <div class="office-toolbar">
      {#if snap}
        <span
          class="connection-badge"
          class:degraded={snap.connection !== "connected"}
          title={copy.connectionStatus}
        >{copy.connection[snap.connection]}</span>
        <button type="button" class="ghost-btn" onclick={retry} disabled={snap.refreshing}>
          <RefreshCw size={13} />{snap.refreshing ? copy.refreshing : copy.refresh}
        </button>
      {/if}
    </div>
  </header>

  {#if openError}
    <div class="state error">
      <CircleAlert size={20} />
      <span>{$officeCatalog.language === "zh" ? copy.withDetail(copy.loadFailed, openError) : copy.loadFailed}</span>
    </div>
  {:else if !snap}
    <div class="state"><Activity size={20} /><span>{copy.connectingOffice}</span></div>
  {:else if snap.status === "error"}
    <div class="state error">
      <CircleAlert size={20} />
      <span>{officeError($officeCatalog.language, copy.loadFailed, snap.error?.message)}</span>
      <button type="button" class="secondary-btn" onclick={retry}>{copy.retry}</button>
    </div>
  {:else if snap.status === "closed"}
    <div class="state"><span>{copy.closed}</span></div>
  {:else}
    <!-- VO06 onboarding：目标 → 导入/skip → 幂等 bootstrap → 分析师续建，
         状态全从 db 推导，刷新/重连回到同一进度。 -->
    <OfficeOnboardingPanel
      {slug}
      {isAdmin}
      hasReport={(snap.reports.length ?? 0) > 0}
      hasInitialTask={snap.tasks.some((task) => task.id === "office_task:pm_initial")}
      {analystId}
    />
    <div class="office-grid">
      <!-- 左：花名册 -->
      <section class="panel" aria-label={copy.rosterLabel}>
        <h3><Users size={14} />{copy.roster}</h3>
        {#if virtualEmployees.length === 0}
          <div class="empty">{copy.noEmployees}</div>
        {:else}
          {#each virtualEmployees as employee (employee.id)}
            <article class="employee">
              <div class="employee-main">
                <strong>{officeMemberName(employee, copy)}</strong>
                <span class="role">{employee.roleKey === "project-manager" ? copy.projectManager : employee.roleKey === "data-analyst" ? copy.analyst : employee.roleKey ?? copy.noRole}</span>
              </div>
              <span class="status status-{employee.status}">{copy.employeeStatus[employee.status]}</span>
              {#if availableActions(employee).length > 0}
                <div class="employee-actions">
                  {#each availableActions(employee) as action (action)}
                    <button
                      type="button"
                      class="action-btn"
                      disabled={busyKey !== null}
                      onclick={() => void runLifecycle(employee, action)}
                    >
                      {#if action === "pause"}<Pause size={11} />{copy.pause}
                      {:else if action === "resume"}<Play size={11} />{copy.resume}
                      {:else}<UserMinus size={11} />{copy.retire}{/if}
                    </button>
                  {/each}
                </div>
              {/if}
            </article>
          {/each}
        {/if}
        {#if humanMembers.length > 0}
          <h4>{copy.humanMembers}</h4>
          {#each humanMembers as member (member.id)}
            <article class="employee human">
              <div class="employee-main">
                <strong>{officeMemberName(member, copy)}</strong>
                {#if member.isAdmin}<span class="role">{copy.admin}</span>{/if}
              </div>
            </article>
          {/each}
        {/if}
        {#if actionError}
          <div class="action-error">{officeError($officeCatalog.language, copy[actionError.key], actionError.detail)}</div>
        {/if}
      </section>

      <!-- 中：活动流 + 钻取 -->
      <section class="panel" aria-label={copy.activity}>
        <h3><Activity size={14} />{copy.activity}</h3>
        {#if snap.activity.length === 0}
          <div class="empty">{copy.noActivity}</div>
        {:else}
          <div class="activity-list">
            {#each snap.activity as item (item.id)}
              <article
                class="activity-card"
                class:selected={item.id === selectedId}
                class:task-failed={item.kind === "task" && item.status === "failed"}
              >
                <button type="button" class="activity-summary" onclick={() => (selectedId = selectedId === item.id ? null : item.id)}>
                  <span class="kind kind-{item.kind}"><span aria-hidden="true">{copy.activityKind[item.kind]}</span></span>
                  <span class="activity-title">{officeActivityTitle(item, copy)}</span>
                  <time>{formatTime(item.at)}</time>
                </button>

                {#if item.id === selectedId && selected}
                  <div class="drilldown">
                    {#if selected.kind === "task" && selected.taskId}
                      {@const task = snap.tasks.find((candidate) => candidate.id === selected.taskId)}
                      {#if task}
                        <dl>
                          <div><dt>{copy.status}</dt><dd class:task-error={task.status === "failed"}>{copy.taskStatus[task.status]}</dd></div>
                          <div><dt>{copy.goal}</dt><dd>{officeGeneratedText(task.id, task.goal, copy)}</dd></div>
                          <div><dt>{copy.delegation}</dt><dd>{nameOf(task.assignerId)} → {nameOf(task.assigneeId)}</dd></div>
                          <div><dt>{copy.hierarchy}</dt><dd>{copy.taskDepth(task.depth, task.parentId)}</dd></div>
                          <div><dt>{copy.due}</dt><dd>{formatTime(task.dueAt)}</dd></div>
                          {#if task.status === "failed" && task.errorMessage}
                            <div><dt>{copy.taskError}</dt><dd class="task-error" data-testid="office-task-error">{task.errorMessage === WORKBOOK_WRITE_ARCHIVED ? writeIssueText({ code: "workbook-archived" }, $officeCatalog.language) : task.errorMessage === WORKBOOK_WRITE_UNCONFIRMED ? writeIssueText({ code: "unconfirmed" }, $officeCatalog.language) : task.errorMessage}</dd></div>
                          {:else if task.resultSummary}
                            <div><dt>{copy.result}</dt><dd>{officeTaskResult(task, copy)}</dd></div>
                          {/if}
                        </dl>
                        {#if task.status === "failed" && isAdmin && task.errorMessage !== WORKBOOK_WRITE_UNCONFIRMED}
                          <button
                            type="button"
                            class="secondary-btn"
                            data-testid="retry-office-task"
                            disabled={busyKey !== null || isWorkspaceWriteLocked()}
                            onclick={() => void retryFailedTask(task.id)}
                          >
                            <RefreshCw size={12} />{busyKey === `retry:${task.id}` ? copy.retryingTask : copy.retryTask}
                          </button>
                        {/if}
                        {#if snap.messages.some((message) => message.taskId === task.id)}
                          <h5>{copy.relatedMessages}</h5>
                          {#each snap.messages.filter((message) => message.taskId === task.id) as message (message.id)}
                            <p class="thread"><strong>{nameOf(message.authorId)}</strong>{officeGeneratedText(message.id, message.body, copy)}</p>
                          {/each}
                        {/if}
                        {#if snap.reports.some((report) => report.taskId === task.id)}
                          <h5>{copy.relatedReports}</h5>
                          {#each snap.reports.filter((report) => report.taskId === task.id) as report (report.id)}
                            <button type="button" class="thread-link" onclick={() => (selectedId = report.id)}>
                              {copy.reportWithDate(officeGeneratedText(report.id, report.summary, copy), formatTime(report.createdAt))}
                            </button>
                          {/each}
                        {/if}
                      {:else}
                        <p class="thread">{copy.noTaskDetails}</p>
                      {/if}
                    {:else if selected.kind === "report"}
                      {@const report = snap.reports.find((candidate) => candidate.id === selected.id)}
                      {#if report}
                        <dl>
                          <div><dt>{copy.summary}</dt><dd>{officeGeneratedText(report.id, report.summary, copy)}</dd></div>
                          {#if report.nextSteps.length}<div><dt>{copy.nextSteps}</dt><dd>{report.nextSteps.map((step) => officeGeneratedText(report.id, step, copy)).join(copy.stepSeparator)}</dd></div>{/if}
                          {#if report.blockedBy}<div><dt>{copy.blockedBy}</dt><dd>{$officeCatalog.language === "en" && report.id.startsWith("office_report:pm_report_") ? copy.reportBlockedReason : report.blockedBy}</dd></div>{/if}
                          <div><dt>{copy.author}</dt><dd>{nameOf(report.authorId)}</dd></div>
                          <div><dt>{copy.recipient}</dt><dd>{nameOf(report.toId)}</dd></div>
                        </dl>
                        {#if report.taskId}
                          <button type="button" class="thread-link" onclick={() => (selectedId = report.taskId)}>
                            {copy.viewRelatedTask(report.taskId)}
                          </button>
                        {/if}
                      {/if}
                    {:else if selected.kind === "message"}
                      {@const message = snap.messages.find((candidate) => candidate.id === selected.id)}
                      {#if message}
                        <p class="thread">{officeGeneratedText(message.id, message.body, copy)}</p>
                        <dl>
                          <div><dt>{copy.author}</dt><dd>{nameOf(message.authorId)}</dd></div>
                          {#if message.toId}<div><dt>{copy.recipient}</dt><dd>{nameOf(message.toId)}</dd></div>{/if}
                        </dl>
                        {#if message.taskId}
                          <button type="button" class="thread-link" onclick={() => (selectedId = message.taskId)}>
                            {copy.viewRelatedTask(message.taskId)}
                          </button>
                        {/if}
                      {/if}
                    {:else if selected.kind === "notification"}
                      {@const notification = snap.notifications.find((candidate) => candidate.id === selected.id)}
                      {#if notification}
                        <dl>
                          <div><dt>{copy.type}</dt><dd>{copy.notificationPurpose[notification.purpose]}</dd></div>
                          <div><dt>{copy.content}</dt><dd>{officeNotificationBody(notification, copy) || officeNotificationTitle(notification, copy) || copy.officeNotification}</dd></div>
                          {#if notification.fromEmployeeId}<div><dt>{copy.requester}</dt><dd>{nameOf(notification.fromEmployeeId)}</dd></div>{/if}
                          {#if notification.resolvedAt}
                            <div><dt>{copy.resolved}</dt><dd>{copy.withDetail(formatTime(notification.resolvedAt), officeResolution(notification.resolution ?? "", copy))}</dd></div>
                          {/if}
                          {#each Object.entries(notification.payload) as [key, value]}
                            <div><dt>{key}</dt><dd>{String(value)}</dd></div>
                          {/each}
                        </dl>
                        {#if !notification.resolvedAt && notification.payload.question_type !== "ddl"}
                          <button
                            type="button"
                            class="secondary-btn"
                            disabled={busyKey !== null || isWorkspaceWriteLocked()}
                            onclick={() => void resolveSelectedNotification(notification.id)}
                          ><Check size={12} />{copy.markResolved}</button>
                        {/if}
                        {#if notification.taskId}
                          <button type="button" class="thread-link" onclick={() => (selectedId = notification.taskId)}>
                            {copy.viewRelatedTask(notification.taskId)}
                          </button>
                        {/if}
                      {/if}
                    {/if}
                  </div>
                {/if}
              </article>
            {/each}
          </div>
        {/if}
      </section>

      <!-- 右：现有通知收件箱 -->
      <section class="panel" aria-label={copy.inbox}>
        <h3><Inbox size={14} />{copy.inbox}</h3>
        {#if pendingNotifications.length > 0}
          <p class="inbox-hint">{copy.pendingNotifications(pendingNotifications.length)}</p>
        {/if}
        <RiskNotificationInbox {slug} />
      </section>
    </div>
  {/if}
</div>

<style>
  .office-screen {
    display: flex;
    height: 100%;
    min-height: 0;
    flex-direction: column;
    gap: 12px;
    padding: 18px 22px;
    overflow-y: auto;
  }

  .office-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-shrink: 0;
  }

  .office-title {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 8px;
    color: var(--text-1);
  }

  .office-title h2 {
    margin: 0;
    font-size: 16px;
  }

  .office-goal {
    overflow: hidden;
    max-width: 480px;
    color: var(--text-2);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .office-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .connection-badge {
    padding: 3px 9px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--success-bg);
    color: var(--success);
    font-size: 11px;
  }

  .connection-badge.degraded {
    background: var(--warning-bg);
    color: var(--warning);
  }

  .office-grid {
    display: grid;
    flex: 1;
    min-height: 0;
    grid-template-columns: minmax(230px, 300px) minmax(0, 1fr) minmax(250px, 320px);
    gap: 14px;
    align-items: start;
  }

  .panel {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 9px;
    padding: 14px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface-2);
  }

  .panel h3 {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    color: var(--text-1);
    font-size: 13px;
  }

  .panel h4 {
    margin: 10px 0 2px;
    color: var(--text-3);
    font-size: 11px;
  }

  .panel h5 {
    margin: 8px 0 4px;
    color: var(--text-2);
    font-size: 11px;
  }

  .employee {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 9px 10px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface);
  }

  .employee-main {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .employee-main strong {
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }

  .role {
    flex-shrink: 0;
    color: var(--text-3);
    font-size: 11px;
    white-space: nowrap;
  }

  .status {
    align-self: flex-start;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
  }

  .status-active { background: var(--success-bg); color: var(--success); }
  .status-paused { background: var(--warning-bg); color: var(--warning); }
  .status-retired { background: var(--soft); color: var(--text-3); }
  .status-provisioning { background: var(--soft); color: var(--text-3); }

  .employee-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }

  .action-btn {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 4px 7px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--surface-2);
    color: var(--text-2);
    font-size: 11px;
    cursor: pointer;
  }

  .action-btn:hover:not(:disabled) {
    border-color: var(--primary);
    color: var(--primary);
  }

  .action-btn:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }

  .action-error {
    padding: 7px 9px;
    border-radius: 7px;
    background: var(--error-bg);
    color: var(--error);
    font-size: 11px;
  }

  .activity-list {
    display: flex;
    flex-direction: column;
    gap: 7px;
  }

  .activity-card {
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface);
  }

  .activity-card.selected {
    border-color: var(--primary);
  }

  .activity-summary {
    display: grid;
    width: 100%;
    grid-template-columns: auto 1fr auto;
    gap: 8px;
    align-items: center;
    padding: 8px 10px;
    border: 0;
    background: transparent;
    color: var(--text-1);
    text-align: left;
    cursor: pointer;
  }

  .kind {
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 11px;
  }

  .kind-task { background: var(--primary-light); color: var(--brand-strong); }
  .kind-report { background: var(--purple-bg); color: var(--purple); }
  .kind-notification { background: var(--warning-bg); color: var(--warning); }

  .activity-title {
    overflow: hidden;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .activity-summary time {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--text-3);
    font-size: 11px;
  }

  .drilldown {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 4px 12px 11px 12px;
    border-top: 1px dashed var(--border);
    color: var(--text-2);
    font-size: 11.5px;
  }

  .drilldown dl {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 6px 0 0;
  }

  .drilldown dl div {
    display: grid;
    grid-template-columns: 58px 1fr;
    gap: 6px;
  }

  .drilldown dt { color: var(--text-3); }
  .drilldown dd { margin: 0; overflow-wrap: anywhere; }
  .drilldown dd.task-error { color: var(--error, #e06c6c); }
  .activity-card.task-failed { border-color: color-mix(in srgb, var(--error, #e06c6c) 45%, var(--border)); }

  .thread {
    margin: 2px 0;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }

  .thread-link {
    align-self: flex-start;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--primary);
    font-size: 11px;
    cursor: pointer;
    text-decoration: underline;
  }

  .inbox-hint {
    margin: 0;
    color: var(--text-2);
    font-size: 11.5px;
  }

  .state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 60px 16px;
    color: var(--text-3);
    font-size: 13px;
    text-align: center;
  }

  .state.error { color: var(--error); }

  .empty {
    padding: 14px 4px;
    color: var(--text-3);
    font-size: 12px;
    line-height: 1.6;
  }

  @media (max-width: 1100px) {
    .office-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
