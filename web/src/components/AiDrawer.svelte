<svelte:options runes={true} />

<script lang="ts">
  import { hostedProviderEnabled } from "../lib/provider-links";
  import { getWebRuntimeConfig } from "../runtime-config";
  import { dashboardCatalog, dashboardDraftCopy } from "../lib/i18n/dashboard";
  import { aiCatalog, aiNoticeText, aiProgressMessage, aiReplyText, aiRuntimeMessage, aiTemplateTask } from "../lib/i18n/ai";
  import { locale, localeTag } from "../lib/i18n/locale";
  import { onDestroy, untrack } from "svelte";
  import { marked } from "marked";
  import { X, Sheet, Search, Coins, Sparkles, Send } from "@lucide/svelte";
  import JijiAssistant, { type JijiState } from "./JijiAssistant.svelte";
  import RowPatchCard from "./RowPatchCard.svelte";
  import DashboardDraftCard from "./DashboardDraftCard.svelte";
  import ResearchPanel from "./ResearchPanel.svelte";
  import { completeResearchSession } from "../lib/research-data";
  import { api } from "../lib/api";
  import { connectWs } from "../lib/ws";
  import {
    buildDrawerContextSnapshot,
    buildDrawerHeaderContextHint,
    buildProposalTargetLabel,
    buildProposalFieldLabels,
    preloadDrawerRowTitles,
  } from "../lib/ai-context-source";
  import { presentAiQuickTasks, submitAiQuickTask } from "../lib/ai-quick-tasks";
  import { editorStore } from "../lib/editor-store.svelte";
  import { referenceCache } from "../lib/reference-cache.svelte";
  import { workbookTemplatesStore } from "../lib/workbook-templates.svelte";
  import { templateSheetKeyForInstance } from "../lib/workbook-templates";
  import { getConnectionState, getCurrentUser, getCurrentWorkspace, isWorkspaceWriteLocked } from "../lib/workspace-store.svelte";
  import { editorUi } from "../features/editor/lib/editor-ui.svelte";
  import {
    createAiDrawerSession,
    researchPauseNotice,
    type AiDrawerContextSnapshot,
    type AiDrawerState,
    type ChatRunStart,
  } from "../lib/ai-drawer";
  import {
    persistDashboardDraft,
    previewDashboardDraft,
    type PersistDashboardDraftResult,
  } from "../features/dashboard/lib/dashboard-draft-card";
  import { getSurreal } from "../lib/surreal";
  import { researchCitationHref } from "../lib/research-citation";
  import {
    citationProbeKey,
    citableCitations,
    createCitationStatusStore,
    rerunQuestionFor,
    summarizeCitationStates,
  } from "../lib/citation-status";
  import { buildReportMarkdown, downloadReportMarkdown } from "../lib/research-export";
  import {
    createProductFeedbackSender,
    isExplicitProductFeedback,
  } from "../lib/product-feedback";
  import type { CitationStatusEntry } from "@surreal-ck/shared";
  import {
    aiAllowanceBucketStatusLabel,
    aiAllowanceLedgerSign,
    formatAllowanceTime,
    loadAiAllowanceSnapshot,
    type DrawerAllowance,
  } from "../lib/ai-allowance";
  import type { AiChatMessage, ResourceCitationDTO, CustomerProductEntitlementView } from "@surreal-ck/shared";
  import type {
    ChatStreamFrame,
    DashboardDraftIntent,
    RecordWriteProposal,
    ResumeDecision,
    RowPatchProposal,
  } from "@surreal-ck/shared";

  const copy = $derived($aiCatalog.messages);
  const readOnly = $derived(isWorkspaceWriteLocked());

  type Props = {
    open?: boolean;
    workspaceSlug?: string | null;
    routeScreen?: string;
    onclose?: () => void;
    contextOverride?: AiDrawerContextSnapshot | null;
  };

  let {
    open = true,
    workspaceSlug = null,
    routeScreen = "workspace",
    onclose,
    contextOverride = null,
  }: Props = $props();

  function emptyState(): AiDrawerState {
    return {
      messages: [],
      pendingIntents: [],
      toolCallsByMessageId: {},
      sending: false,
      sendError: null,
      progressHint: null,
      activeRun: null,
      workspaceSlug: null,
      retryableMessageId: null,
      streamStatus: null,
      regenerateMessageId: null,
    };
  }

  let drawerState: AiDrawerState = $state(emptyState());
  let prompt: string = $state("");
  let promptInput: HTMLTextAreaElement | undefined = $state();
  let feedbackMode = $state(false);
  let feedbackContact = $state("");
  let feedbackSending = $state(false);
  let feedbackError = $state<string | null>(null);
  const feedbackEnabled = hostedProviderEnabled();
  const productFeedbackSender = createProductFeedbackSender();
  let jijiSleeping = $state(false);
  let jijiCompleted = $state(false);
  let wasSending = false;
  let sleepTimer: ReturnType<typeof setTimeout> | null = null;
  let completedTimer: ReturnType<typeof setTimeout> | null = null;
  // composer 显式提交模式：「搜索资源」确定性进入资源检索子 agent（RR-011/RR-014）
  let composerMode: "chat" | "resource-search" = $state("chat");

  const jijiState: JijiState = $derived.by(() => {
    if (drawerState.sendError || feedbackError) return "error";
    if (drawerState.pendingIntents.some((item) => !item.dismissed) || drawerState.progressHint) return "analyzing";
    if (drawerState.sending && drawerState.activeRun) return "thinking";
    if (drawerState.sending || feedbackSending || prompt.trim()) return "listening";
    if (jijiCompleted) return "done";
    if (jijiSleeping) return "sleeping";
    return "idle";
  });

  function showJijiDone(): void {
    jijiSleeping = false;
    jijiCompleted = true;
    if (completedTimer) clearTimeout(completedTimer);
    completedTimer = setTimeout(() => {
      jijiCompleted = false;
    }, 1800);
  }

  function interactWithJiji(): void {
    showJijiDone();
  }

  $effect(() => {
    const sending = drawerState.sending;
    if (wasSending && !sending && !drawerState.sendError) showJijiDone();
    wasSending = sending;
  });

  $effect(() => {
    const canSleep = open
      && drawerState.messages.length === 0
      && !drawerState.sending
      && !drawerState.sendError
      && !prompt.trim();
    if (sleepTimer) clearTimeout(sleepTimer);
    if (!canSleep) {
      jijiSleeping = false;
      return;
    }
    sleepTimer = setTimeout(() => {
      jijiSleeping = true;
    }, 8000);
    return () => {
      if (sleepTimer) clearTimeout(sleepTimer);
    };
  });

  // ── LCA09：历史平台引用按当前权限展示 ──────────────────────────────────────
  // 报告可见性属于用户数据（永不因平台失权隐藏）；这里只加载平台引用的当前权限
  // 四态（可核验/锁定/墓碑/不可用），加载失败 fail closed（暂不可核验）。
  // 状态必须始终是“当前”权限：会话按抽屉打开周期 × 工作区隔离，关闭/切换即失效
  // 重查；导出前强制重新核验；迟到/跨上下文结果按代丢弃。
  const citationStore = createCitationStatusStore();
  let citationStatuses: Map<string, CitationStatusEntry> = $state(new Map());

  $effect(() => {
    if (!open) {
      citationStore.endSession();
      return;
    }
    const contextKey = workspaceSlug ?? "";
    const platformCitations = drawerState.messages
      .flatMap((message) => message.role === "assistant" ? message.citations ?? [] : []);
    const probes = citableCitations(platformCitations);
    if (probes.length === 0) return;
    citationStore.beginSession(contextKey);
    void citationStore.ensure(probes).then((fresh) => {
      if (fresh) citationStatuses = fresh;
    });
  });

  function citationStatusFor(citation: ResourceCitationDTO): CitationStatusEntry | undefined {
    const versionPublicId = citation.platformContent?.versionPublicId;
    if (!versionPublicId) return undefined;
    return citationStatuses.get(citationProbeKey({
      versionPublicId,
      captureEntitlementRevision: citation.platformContent?.entitlementRevision,
    }));
  }

  async function exportReport(message: AiChatMessage): Promise<void> {
    if (!message.citations?.length) return;
    // 导出前强制重新核验：摘录展示判定不用陈旧缓存（当前权限口径）。
    const statuses = await citationStore.refresh(citableCitations(message.citations));
    const markdown = buildReportMarkdown({
      workspaceSlug,
      question: rerunQuestionFor(drawerState.messages, message.id) ?? "",
      answerText: aiReplyText(message, copy),
      citationReasons: copy.citationReason,
      citations: message.citations,
      statuses: statuses ?? citationStatuses,
      capturedAt: message.createdAt,
      exportedAt: new Date().toISOString(),
    });
    downloadReportMarkdown(`${copy.reportFilename}-${new Date().toISOString().slice(0, 10)}.md`, markdown);
  }

  async function rerunResearch(message: AiChatMessage): Promise<void> {
    // 重跑 = 新成果版本：当前授权与收费规则下的全新 run；旧报告原样保留。
    const question = rerunQuestionFor(drawerState.messages, message.id);
    if (!question || drawerState.sending) return;
    await session.sendMessage(question, contextSnapshot(), { composerMode });
  }

  function resolveStreamUrl(streamUrl: string): string {
    if (streamUrl.startsWith("ws://") || streamUrl.startsWith("wss://")) return streamUrl;
    const base = getWebRuntimeConfig()?.apiBaseUrl || globalThis.location?.origin || "http://localhost:8080";
    const absolute = new URL(streamUrl, base);
    absolute.protocol = absolute.protocol === "https:" ? "wss:" : "ws:";
    return absolute.toString();
  }

  async function expectJson<T>(res: Response, fallback: string): Promise<T> {
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
      throw Object.assign(new Error(body?.error?.message ?? fallback), {
        code: body?.error?.code,
        status: res.status,
      });
    }
    return res.json() as Promise<T>;
  }

  const session = createAiDrawerSession({
    pendingStorage: typeof window === "undefined" ? undefined : window.sessionStorage,
    chatClient: {
      async startChat(input) {
        const res = await api.api.chat.$post({
          json: {
            message: input.message,
            contextSnapshot: input.contextSnapshot,
            composerMode: input.composerMode,
            idempotencyKey: input.idempotencyKey,
          },
        });
        return expectJson<ChatRunStart>(res, copy.chatFailed);
      },
      async peekCompletedChat(runId: string, signal: AbortSignal) {
        const res = await api.api.chat.runs[":runId"].result.$get({ param: { runId } }, { init: { signal } });
        if (res.status === 204) return;
        return expectJson<NonNullable<ChatRunStart["result"]>>(res, copy.recoverFailed);
      },
      async recoverChat(runId: string, signal?: AbortSignal) {
        const res = await api.api.chat.runs[":runId"].recover.$post({ param: { runId } }, { init: { signal } });
        return expectJson<ChatRunStart>(res, copy.recoverFailed);
      },
      async resumeChat(runId: string, decision: ResumeDecision, suspendKey?: string, signal?: AbortSignal) {
        const res = await api.api.chat.runs[":runId"].resume.$post({
          param: { runId },
          json: { runId, decision, ...(suspendKey ? { suspendKey } : {}) },
        }, { init: { signal } });
        return expectJson<ChatRunStart>(res, copy.resumeFailed);
      },
      /**
       * PG-1 受栅栏确认写：写与「消费该 suspend」在服务端同一事务内完成。
       * 具名 409（已消费 / run 终态）由 expectJson 抛成带 code 的错误，
       * 卡片据此给固定文案，绝不静默成功。
       */
      async writeProposal(input: {
        runId: string;
        suspendKey: string;
        intent: RowPatchProposal | RecordWriteProposal;
        values: Record<string, unknown>;
      }) {
        const res = await api.api.chat.runs[":runId"]["proposal-write"].$post({
          param: { runId: input.runId },
          json: { suspendKey: input.suspendKey, intent: input.intent, values: input.values },
        });
        return expectJson<{ written: Record<string, unknown>; created: boolean }>(res, copy.proposalFailed);
      },
    },
    connectStream(input) {
      return connectWs({
        url: resolveStreamUrl(input.url),
        params: {
          streamToken: input.streamToken,
          ...(input.afterSegment && input.afterSequence > 0
            ? { after: String(input.afterSequence), afterSegment: input.afterSegment }
            : {}),
        },
        // 断链由恢复端点重新鉴权并换新 stream token，不重用旧许可回放。
        maxReconnects: 0,
        onMessage(message) {
          input.onEvent(message as ChatStreamFrame);
        },
        onOpen: input.onOpen,
        onClose: input.onClose,
        onIdleTimeout: input.onIdleTimeout,
      });
    },
    onChange(next) {
      drawerState = next;
    },
  });

  $effect(() => {
    session.syncWorkspace(workspaceSlug);
    drawerState = session.snapshot();
  });

  // LCA05：共享 AI 额度只读快照——打开抽屉/切换工作区时加载，run 终态后刷新。
  let allowance = $state<DrawerAllowance | null>(null);
  let allowanceLoading = $state(false);
  let allowanceError = $state(false);
  let allowanceTimer: ReturnType<typeof setTimeout> | null = null;
  let allowanceGeneration = 0;
  let allowanceRequest: AbortController | undefined;
  let allowanceScope = "";
  let allowanceConnection: ReturnType<typeof getSurreal> | undefined;
  const allowanceIdentity = $derived(getCurrentUser()?.subject || getCurrentUser()?.email || "");
  const currentAllowanceScope = $derived(workspaceSlug && getCurrentWorkspace()?.dbName &&
    (!getCurrentWorkspace()?.slug || getCurrentWorkspace()?.slug === workspaceSlug)
    ? JSON.stringify([allowanceIdentity, getCurrentWorkspace()?.dbName, workspaceSlug]) : "");

  function resetAllowance() {
    allowanceGeneration += 1;
    allowanceRequest?.abort();
    allowanceRequest = undefined;
    allowanceScope = "";
    allowanceConnection = undefined;
    allowance = null;
    allowanceLoading = false;
    allowanceError = false;
  }

  async function refreshAllowance() {
    const scope = currentAllowanceScope;
    const slug = workspaceSlug;
    if (!open || !scope || !slug) { resetAllowance(); return; }
    if (scope !== allowanceScope) {
      resetAllowance();
      allowanceScope = scope;
    }
    if (allowanceLoading) return;
    const generation = ++allowanceGeneration;
    allowanceRequest = new AbortController();
    const { signal } = allowanceRequest;
    allowanceLoading = true;
    let conn: ReturnType<typeof getSurreal> | undefined;
    const current = () => {
      if (signal.aborted || generation !== allowanceGeneration || !open || currentAllowanceScope !== scope) return false;
      try { return !conn || conn === getSurreal(); } catch { return false; }
    };
    try {
      conn = getSurreal();
      if (!allowanceIdentity && allowanceConnection && conn !== allowanceConnection) allowance = null;
      allowanceConnection = conn;
      const response = await api.api.workspaces[":slug"]["product-entitlement"].$get({ param: { slug } }, {
        init: { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) },
      });
      if (!response.ok) throw new Error(copy.quotaSourceFailed);
      const product = await response.json() as CustomerProductEntitlementView;
      if (product.workspaceSlug !== slug) throw new Error(copy.quotaWorkspaceMismatch);
      if (!current()) return;
      const next = await loadAiAllowanceSnapshot(conn, { ...product.baseSource,
        effectiveFrom: product.effectiveFrom, effectiveUntil: product.effectiveUntil }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      if (current()) { allowance = next; allowanceError = false; }
    } catch {
      if (current()) allowanceError = true;
    } finally {
      // Never change UI from a replaced read or another workspace.
      if (generation === allowanceGeneration && !signal.aborted && currentAllowanceScope === scope) {
        try { if (conn && conn !== getSurreal()) allowanceError = true; } catch { allowanceError = true; }
        allowanceLoading = false;
      }
    }
  }
  $effect(() => {
    const scope = currentAllowanceScope;
    const connected = getConnectionState() === "open";
    if (!open || !scope) { untrack(resetAllowance); return; }
    if (!connected) {
      untrack(() => {
        if (allowanceScope !== scope) { resetAllowance(); allowanceScope = scope; }
        allowanceGeneration += 1;
        allowanceRequest?.abort();
        allowanceLoading = false;
        allowanceError = true;
      });
      return;
    }
    untrack(() => void refreshAllowance());
  });

  $effect(() => {
    // run 到达终态（activeRun 清空、sending 归位）后延迟刷新一次账本。
    if (drawerState.sending || drawerState.activeRun) return;
    if (allowanceTimer) clearTimeout(allowanceTimer);
    allowanceTimer = setTimeout(() => void refreshAllowance(), 800);
  });
  onDestroy(() => {
    if (allowanceTimer) clearTimeout(allowanceTimer);
    allowanceRequest?.abort();
    if (sleepTimer) clearTimeout(sleepTimer);
    if (completedTimer) clearTimeout(completedTimer);
  });

  $effect(() => {
    if (!open || !workspaceSlug || routeScreen !== "editor") return;
    void workbookTemplatesStore.load();
  });

  onDestroy(() => {
    session.dispose();
  });

  /**
   * 发消息时从编辑器当前选择态构建完整快照——每次现算，不缓存，
   * 选择变化后发送的永远是当下状态，不会带陈旧快照。
   */
  function contextSnapshot(): AiDrawerContextSnapshot {
    const snapshot = contextOverride ?? buildDrawerContextSnapshot({
      workspaceSlug,
      routeScreen,
      editor: {
        workbook: editorStore.workbook,
        sheets: editorStore.sheets,
        activeSheetId: editorStore.activeSheetId,
        rows: editorStore.rows,
        visibleColumns: editorStore.visibleColumns,
        selectedRowId: editorUi.selectedRowId,
      },
    });
    return { ...snapshot, workspaceSlug: workspaceSlug ?? undefined, uiLocale: $locale };
  }

  const currentContext = $derived(contextSnapshot());
  const headerContextHint = $derived(buildDrawerHeaderContextHint(currentContext, editorStore, referenceCache, copy));

  $effect(() => {
    if (!open) return;
    const proposals = drawerState.pendingIntents.flatMap((pending) =>
      !pending.dismissed && pending.proposal ? [pending.proposal] : [],
    );
    preloadDrawerRowTitles(editorStore, [
      { sheetId: currentContext.sheet?.id, recordId: currentContext.selectedRow?.id },
      ...proposals,
    ], referenceCache);
  });

  const activeSheet = $derived(
    editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId),
  );
  const currentTemplate = $derived(
    editorStore.workbook?.templateRef
      ? workbookTemplatesStore.templates.find((template) => template.id === editorStore.workbook?.templateRef)
      : undefined,
  );
  const currentTemplateSheetKey = $derived(
    templateSheetKeyForInstance(currentTemplate, activeSheet, editorStore.sheets),
  );
  const templateQuickTasks = $derived(
    presentAiQuickTasks(currentTemplate, currentTemplateSheetKey, getCurrentWorkspace()?.role)
      .map((action) => ({ ...action, task: aiTemplateTask(action.task, copy) })),
  );

  function openFeedback(): void {
    if (!feedbackEnabled) return;
    feedbackMode = true;
    composerMode = "chat";
    promptInput?.focus();
  }

  async function sendPrompt(): Promise<void> {
    const next = prompt;
    if (!next.trim() || feedbackSending || drawerState.sending) return;
    if (feedbackMode || (composerMode === "chat" && isExplicitProductFeedback(next))) {
      if (!feedbackEnabled) {
        feedbackError = copy.feedbackUnavailable;
        return;
      }
      feedbackSending = true;
      feedbackError = null;
      try {
        const receipt = await productFeedbackSender.submit({ text: next, contact: feedbackContact });
        session.appendLocalExchange(next, copy.feedbackReceipt(receipt.id.slice(0, 8)));
        prompt = "";
        showJijiDone();
      } catch (error) {
        feedbackMode = true;
        feedbackError = $aiCatalog.language === "zh" && error instanceof Error ? error.message : copy.feedbackError;
      } finally {
        feedbackSending = false;
      }
      return;
    }
    feedbackError = null;
    if (readOnly || !session.canSendMessage()) return;
    const sending = session.sendMessage(next, contextSnapshot(), { composerMode });
    prompt = "";
    await sending;
  }

  function useExample(text: string): void {
    prompt = text;
  }

  /**
   * 仪表盘草稿卡的预览/保存：均以当前 workspace 的浏览器 SurrealDB 会话直连——
   * 预览执行 D3-02 编译出的只读聚合，保存走 D3-01 dashboard_page 写入路径
   * （PERMISSIONS 兜底，拒绝时中文错误，卡片保留可重试）。
   */
  function previewDashboardDraftFor(intent: DashboardDraftIntent) {
    return () => previewDashboardDraft(getSurreal(), intent);
  }

  function saveDashboardDraftFor(intent: DashboardDraftIntent) {
    return async (): Promise<PersistDashboardDraftResult> => {
      let conn;
      try {
        conn = getSurreal();
      } catch {
        return { ok: false, message: copy.noDatabase };
      }
      return persistDashboardDraft(conn, intent);
    };
  }

  /**
   * 人工检索完成：先浏览器直连把 research_session 置 completed（幂等可重试），
   * 再用已保存资源 id resume workflow；resume 失败由 panel 显示 finishError 供重试。
   */
  function finishResearchFor(messageId: string, suspendKey?: string) {
    return async (input: { sessionId: string; runId?: string; resourceIds: string[] }): Promise<void> => {
      await completeResearchSession(getSurreal(), input.sessionId);
      await session.finishResearch(messageId, input.resourceIds, suspendKey);
    };
  }

  /**
   * 每张暂停卡的渲染键：`suspendKey`（本次暂停）优先，缺席时退回 `runId|kind`（老事件）。
   * 不能只用 messageId+kind——同一 run 的第二次暂停会与第一次撞键，被 Svelte 当成同一节点复用。
   */
  function pendingIntentKey(pending: AiDrawerState["pendingIntents"][number]): string {
    return pending.suspendKey ?? `${pending.runId}|${pending.kind}`;
  }

  function visiblePendingFor(messageId: string) {
    return drawerState.pendingIntents.filter((item: AiDrawerState["pendingIntents"][number]) =>
      item.messageId === messageId && !item.dismissed,
    );
  }

  marked.setOptions({ breaks: true });

  function sanitizeHtml(html: string): string {
    if (typeof document === "undefined") return html;
    const template = document.createElement("template");
    template.innerHTML = html;
    const blocked = template.content.querySelectorAll("script,style,iframe,object,embed,link,meta");
    blocked.forEach((node) => node.remove());
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_ELEMENT);
    const elements: Element[] = [];
    while (walker.nextNode()) elements.push(walker.currentNode as Element);
    for (const el of elements) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        if (name.startsWith("on")) el.removeAttribute(attr.name);
        if ((name === "href" || name === "src") && (value.startsWith("javascript:") || value.startsWith("data:text/html"))) {
          el.removeAttribute(attr.name);
        }
      }
      if (el.tagName.toLowerCase() === "a") {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noreferrer");
      }
    }
    return template.innerHTML;
  }

  function renderMarkdown(text: string): string {
    return sanitizeHtml(marked.parse(text) as string);
  }
</script>

{#if open}
  <aside class="ai-drawer" lang={localeTag($aiCatalog.language)} aria-label={copy.title}>
    <header>
      <JijiAssistant state={jijiState} size={46} interactive oninteract={interactWithJiji} />
      <div class="header-copy">
        <strong>{copy.title}</strong>
        <span title={headerContextHint}>{headerContextHint}</span>
      </div>
      <button type="button" class="icon-btn" aria-label={copy.close} onclick={() => onclose?.()}>
        <X size={16} />
      </button>
    </header>

    {#if templateQuickTasks.length > 0}
      <div class="quick-actions template-actions">
        {#each templateQuickTasks as action (action.task.key)}
          <button
            type="button"
            disabled={action.disabled || feedbackSending}
            title={action.disabled ? copy.adminRequired : action.task.label}
            onclick={() => void submitAiQuickTask(action, session, contextSnapshot)}
          >
            <Sparkles size={14} />
            <span>{action.task.label}</span>
            {#if action.disabled}<small>{copy.adminRequired}</small>{/if}
          </button>
        {/each}
        {#if feedbackEnabled}<button type="button" disabled={feedbackSending} onclick={openFeedback}><span>{copy.feedback}</span></button>{/if}
      </div>
    {:else}
      <div class="quick-actions">
        <button type="button" disabled={feedbackSending} onclick={() => useExample(copy.workbookExample)}>
          <Sheet size={14} />{copy.workbook}
        </button>
        <button type="button" disabled={feedbackSending} onclick={() => useExample(copy.findExample)}>
          <Search size={14} />{copy.find}
        </button>
        <button type="button" disabled={feedbackSending} onclick={() => useExample(copy.chartExample)}>
          <Coins size={14} />{copy.chart}
        </button>
        {#if feedbackEnabled}<button type="button" disabled={feedbackSending} onclick={openFeedback}>{copy.feedback}</button>{/if}
      </div>
    {/if}

    {#if drawerState.sendError}
      <div class="send-error-row">
        {#if drawerState.streamStatus === "retryable"}
          <p class="send-error interrupt-banner" role="alert">{copy.answerInterrupted}</p>
        {/if}
        <p class="send-error header-error" role="alert">{aiRuntimeMessage(drawerState.sendError, copy, copy.sendProblem)}</p>
        {#if drawerState.streamStatus === "retryable"}
          <!-- dot 复核 #798：断网/503 只说明结果没取到，旧轮可能已成功——只许续读核对，不显示重生成 -->
          <button type="button" class="retry-message" disabled={drawerState.sending} onclick={() => void session.retryStream()}>
            {copy.retryStream}
          </button>
        {:else if drawerState.retryableMessageId}
          <button
            type="button"
            class="retry-message"
            disabled={drawerState.sending}
            onclick={() => void session.retryMessage(drawerState.retryableMessageId!)}
          >{copy.recover}</button>
        {/if}
        {#if drawerState.regenerateMessageId}
          <button
            type="button"
            class="retry-message"
            disabled={drawerState.sending}
            onclick={() => void session.regenerateMessage(drawerState.regenerateMessageId!)}
          >{copy.regenerate}</button>
        {/if}
      </div>
    {/if}

    {#if drawerState.streamStatus === "reconnecting"}
      <div class="progress-hint" aria-live="polite">{copy.reconnectingStream}</div>
    {:else if drawerState.progressHint}
      <div class="progress-hint" aria-live="polite">{aiProgressMessage(drawerState.progressHint, copy)}</div>
    {/if}

    <div class="conversation">
      {#if drawerState.messages.length === 0}
        <div class="empty">
          <JijiAssistant state={jijiState} size={148} interactive oninteract={interactWithJiji} />
          <strong>{copy.empty}</strong>
          <small>{headerContextHint}</small>
        </div>
      {:else}
        <div class="message-list">
          {#each drawerState.messages as message (message.id)}
            <article class="message" class:user-message={message.role === "user"} class:assistant-message={message.role === "assistant"}>
              {#if message.role === "assistant" && !message.content && !message.replyParts?.length && drawerState.sending}
                <p class="typing"><span></span><span></span><span></span></p>
              {:else if message.role === "assistant"}
                {#each message.replyParts ?? [message.content] as part}
                  {#if typeof part === "string"}
                    <div class="md-content" dir="auto">{@html renderMarkdown(part)}</div>
                  {:else if part.code === "sourceFacts" || part.code === "workspaceMaterials" || part.code === "modelAnalysis" || part.code === "coverageDetails"}
                    <h3>{aiNoticeText(part, copy)}</h3>
                  {:else}
                    <p dir="auto">{aiNoticeText(part, copy)}</p>
                  {/if}
                {/each}
                {#if message.citations?.length}
                  {@const summary = summarizeCitationStates(message.citations, citationStatuses)}
                  <p class="citation-states" role="status">
                    {copy.reportVisible}{summary.verifiable > 0 ? copy.verifiableCitations(summary.verifiable) : ""}
                    {summary.locked > 0 ? copy.lockedCitations(summary.locked) : ""}
                    {summary.tombstoned > 0 ? copy.removedCitations(summary.tombstoned) : ""}
                    {summary.unavailable > 0 ? copy.unavailableCitations(summary.unavailable) : ""}
                    {summary.workspace > 0 ? copy.workspaceCitations(summary.workspace) : ""}
                    {summary.incompletePointer > 0 ? copy.incompleteCitations(summary.incompletePointer) : ""}
                  </p>
                  <ol class="citations" aria-label={copy.citations}>
                    {#each message.citations as citation (citation.index)}
                      <li value={citation.index}>
                        {#if citation.platformContent}
                          {@const href = researchCitationHref(workspaceSlug, citation)}
                          {@const status = citationStatusFor(citation)}
                          {#if status?.state === "verifiable" && href}
                            <a {href} target="_blank" rel="noreferrer">{citation.title} · {copy.authorized}</a>
                          {:else if status?.state === "locked"}
                            <span>{citation.title} · {copy.citationLocked(copy.citationReason[status.reason ?? "unknown"])}</span>
                          {:else if status?.state === "tombstoned"}
                            <span>{citation.title} · {copy.citationRemoved(copy.citationReason[status.reason ?? "unknown"])}</span>
                          {:else if status?.state === "unavailable"}
                            <span>{citation.title} · {copy.citationUnavailable(copy.citationReason[status.reason ?? "unknown"])}</span>
                          {:else if href}
                            <a {href} target="_blank" rel="noreferrer">{citation.title} · {copy.exactCitation}</a>
                          {:else}
                            <span>{citation.title} · {copy.incompleteCitation}</span>
                          {/if}
                        {:else if citation.sourceUrl}
                          <a href={citation.sourceUrl} target="_blank" rel="noreferrer">{citation.title}</a>
                        {:else}
                          <span>{citation.title}</span>
                        {/if}
                      </li>
                    {/each}
                  </ol>
                  <div class="report-actions">
                    <button type="button" class="report-action" onclick={() => void exportReport(message)}>{copy.exportReport}</button>
                    <button type="button" class="report-action" disabled={drawerState.sending} onclick={() => void rerunResearch(message)}>
                      {copy.rerun}
                    </button>
                  </div>
                {/if}
                {@const toolCalls = drawerState.toolCallsByMessageId[message.id] ?? []}
                {#if toolCalls.length}
                  <details class="tool-trace">
                    <summary>{copy.toolCalls}</summary>
                    {#each toolCalls as toolCall, index (`${toolCall.toolName}-${index}`)}
                      <code>{toolCall.toolName}</code>
                    {/each}
                  </details>
                {/if}
              {:else}
                <p class="user-text" dir="auto">{message.content}</p>
              {/if}
            </article>

            {#each visiblePendingFor(message.id) as pending (pendingIntentKey(pending))}
              <div class="intent-card">
                {#if pending.kind === "ambiguous-candidates" || pending.kind === "resource-candidates"}
                  <span>{pending.kind === "ambiguous-candidates" ? copy.chooseResult : copy.chooseSource}</span>
                  <div class="candidate-list">
                    {#each pending.candidates ?? [] as candidate (candidate.id)}
                      <button type="button" disabled={drawerState.sending} onclick={() => void session.chooseCandidate(pending.messageId, candidate.id, pendingIntentKey(pending))}>
                        <strong>{candidate.label}</strong>
                        {#if candidate.summary}<small>{candidate.summary}</small>{/if}
                      </button>
                    {/each}
                    <button type="button" disabled={drawerState.sending} onclick={() => session.dismissPendingIntent(pending.messageId, pendingIntentKey(pending))}>
                      {copy.cancelQuestion}
                    </button>
                  </div>
                {:else if pending.kind === "authorization_changed"}
                  <span>{copy.reply[researchPauseNotice(pending.authorizationChange)]}</span>
                  <button type="button" onclick={() => void session.continueResearch(pending.messageId, "research-retry", pending.suspendKey)}>{copy.searchAgain}</button>
                  <button type="button" onclick={() => void session.continueResearch(pending.messageId, "research-continue-current", pending.suspendKey)}>{copy.continueResearch}</button>
                {:else if pending.kind === "manual-research" && pending.research}
                  <ResearchPanel
                    sessionId={pending.research.sessionId}
                    runId={pending.runId}
                    query={pending.research.query}
                    resourceType={pending.research.resourceType}
                    recordId={editorUi.selectedRowId ?? undefined}
                    finish={finishResearchFor(pending.messageId, pending.suspendKey)}
                  />
                {:else if pending.proposal}
                  {#key `${pending.writeCommitted ?? false}:${pending.writeUnconfirmed ?? false}`}
                    <RowPatchCard
                      proposal={pending.proposal}
                      fieldLabels={buildProposalFieldLabels(pending.proposal, editorStore, copy)}
                      targetLabel={buildProposalTargetLabel(pending.proposal, editorStore, referenceCache, copy)}
                      session={session}
                      messageId={pending.messageId}
                      suspendKey={pending.suspendKey}
                      initiallyCommitted={pending.writeCommitted}
                      initiallyUnconfirmed={pending.writeUnconfirmed}
                      resume={(decision) => session.resumeWrite(pending.messageId, decision.kind, pending.suspendKey)}
                    />
                  {/key}
                {:else if pending.dashboardDraft}
                  <DashboardDraftCard
                    intent={pending.dashboardDraft}
                    preview={previewDashboardDraftFor(pending.dashboardDraft)}
                    save={saveDashboardDraftFor({ ...pending.dashboardDraft, title: dashboardDraftCopy(pending.dashboardDraft, $dashboardCatalog.messages).title })}
                    resume={(decision) => session.resumeWrite(pending.messageId, decision.kind, pending.suspendKey)}
                  />
                {:else}
                  <!-- 防御性兜底：suspend 白名单外的未知 intent 正常不可达。若出现，给出明确文案与确认/拒绝入口，避免无按钮死卡。 -->
                  <span>{copy.unsupportedIntent}</span>
                  <div class="candidate-list">
                    <button type="button" onclick={() => void session.resumeWrite(pending.messageId, "write-confirmed", pending.suspendKey)}>{copy.continue}</button>
                    <button type="button" onclick={() => void session.resumeWrite(pending.messageId, "write-rejected", pending.suspendKey)}>{copy.cancel}</button>
                  </div>
                {/if}
              </div>
            {/each}
          {/each}
        </div>
      {/if}
    </div>

    {#if allowanceError}
      <!-- This is background read status, not the result of a submitted action.
           Announce it politely without competing with an action's urgent alert. -->
      <div class="allowance-line allowance-error" role="status">
        <span>{copy.allowanceReadFailed}</span>
        <button type="button" class="feedback-link" disabled={allowanceLoading} onclick={() => void refreshAllowance()}>{copy.allowanceRetry}</button>
      </div>
    {:else if allowanceLoading && !allowance}
      <div class="allowance-line allowance-status" role="status">{copy.allowanceReading}</div>
    {/if}
    {#if allowance?.quote}
      <div class="allowance-line" role="status">
        {#if allowanceError || allowanceLoading}<span>{copy.allowanceLastRead}</span>{/if}
        <Coins size={12} />
        {copy.estimatedAllowance(allowance.quote.amount, allowance.available)}
        {#if allowance.reserved > 0}{copy.reserved(allowance.reserved)}{/if}
        {#if allowance.suspended > 0}{copy.suspended(allowance.suspended)}{/if}
        {#if allowance.terminated > 0}{copy.terminated(allowance.terminated)}{/if}
        {#if allowance.pending > 0}{copy.pending(allowance.pending)}{/if}
        {#if allowance.unavailable > 0}{copy.unavailable(allowance.unavailable)}{/if}
        {#if allowance.expired > 0}{copy.expired(allowance.expired)}{/if}
        {#if allowance.available < allowance.quote.amount}
          <span class="allowance-low">{copy.lowAllowance}</span>
          {#if feedbackEnabled}<button type="button" class="feedback-link" disabled={feedbackSending} onclick={openFeedback}>{copy.allowanceFeedback}</button>{/if}
        {/if}
        {#if allowance.notices[0]}
          {@const notice = allowance.notices[0]}
          <span class="allowance-notice">{copy.creditNotice(notice.threshold)}</span>
        {/if}
      </div>
    {/if}
    {#if allowance && (allowance.buckets.length > 0 || allowance.entries.length > 0)}
      <details class="allowance-ledger">
        <summary>{copy.allowanceLedger}</summary>
        {#if allowance.buckets.length > 0}
          <ul class="allowance-buckets">
            {#each allowance.buckets as bucket (bucket.id)}
              {@const expiration = formatAllowanceTime(bucket.expires_at, $aiCatalog.language)}
              <li>
                <span class="bucket-label">{bucket.label || copy.bucketKind[bucket.kind]}</span>
                <span class="bucket-amount">{bucket.available + bucket.reserved}/{bucket.total}</span>
                <span class="bucket-meta">
                  {aiAllowanceBucketStatusLabel(bucket, copy)}{#if expiration}{copy.expiresAt(expiration)}{/if}
                </span>
              </li>
            {/each}
          </ul>
        {/if}
        {#if allowance.entries.length > 0}
          <p class="ledger-hint">{copy.ledgerHint}</p>
          <ul class="allowance-entries">
            {#each allowance.entries as entry (entry.id)}
              <li>
                <span class="entry-kind">{copy.ledgerKind[entry.kind]}</span>
                <span class="entry-amount">{aiAllowanceLedgerSign(entry.kind)}{entry.amount}</span>
                <span class="entry-time">{formatAllowanceTime(entry.created_at, $aiCatalog.language)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </details>
    {/if}
    <form class="composer" onsubmit={(event) => { event.preventDefault(); void sendPrompt(); }}>
      {#if feedbackMode}
        <div class="feedback-info">
          <span>{copy.feedbackMode}</span>
          <input bind:value={feedbackContact} maxlength="200" placeholder={copy.contactPlaceholder} aria-label={copy.contactLabel} disabled={feedbackSending} />
        </div>
      {/if}
      {#if feedbackError}<p class="send-error" role="alert">{feedbackError}</p>{/if}
      <textarea
        bind:this={promptInput}
        bind:value={prompt}
        rows="3"
        placeholder={feedbackMode ? copy.feedbackPlaceholder : composerMode === "resource-search" ? copy.searchPlaceholder : copy.messagePlaceholder}
        aria-label={feedbackMode ? copy.feedback : composerMode === "resource-search" ? copy.searchResources : copy.messagePlaceholder}
        disabled={feedbackSending || (drawerState.sending && !!drawerState.activeRun)}
        onkeydown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            void sendPrompt();
          }
        }}
      ></textarea>
      <div class="composer-actions">
        <button
          type="button"
          class="mode-btn"
          disabled={feedbackSending}
          class:active={composerMode === "resource-search"}
          aria-pressed={composerMode === "resource-search"}
          onclick={() => {
            composerMode = composerMode === "resource-search" ? "chat" : "resource-search";
            if (composerMode === "resource-search") feedbackMode = false;
          }}
        >
          {copy.searchResources}
        </button>
        {#if feedbackEnabled}<button
          type="button"
          class="mode-btn"
          disabled={feedbackSending}
          class:active={feedbackMode}
          aria-pressed={feedbackMode}
          onclick={() => { if (feedbackMode) feedbackMode = false; else openFeedback(); }}
        >{copy.feedbackToggle}</button>{/if}
        <button type="submit" class="primary-btn" disabled={!prompt.trim() || drawerState.sending || feedbackSending || (readOnly && !feedbackMode)}>
          <Send size={14} color="#fff" />{drawerState.sending || feedbackSending ? copy.sending : feedbackMode ? copy.sendFeedback : copy.send}
        </button>
      </div>
    </form>
  </aside>
{/if}

<style>
  .ai-drawer {
    position: absolute;
    top: 0;
    right: 0;
    z-index: 30;
    display: flex;
    width: min(420px, 36vw);
    min-width: 360px;
    height: 100%;
    flex-direction: column;
    border-left: 2px solid var(--border-dark);
    background: var(--surface);
    box-shadow: -4px 0 24px rgba(0, 0, 0, .08);
  }

  header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 16px 18px 14px;
    border-bottom: 1px solid var(--border);
    background: var(--bg);
  }

  .header-copy {
    display: grid;
    min-width: 0;
    gap: 2px;
  }

  .header-copy strong {
    color: var(--text-1);
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 0;
  }

  .header-copy span {
    overflow: hidden;
    color: var(--text-3);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  header .icon-btn {
    margin-left: auto;
  }

  .quick-actions {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(70px, 1fr));
    gap: 8px;
    padding: 12px 18px;
    border-bottom: 1px solid var(--border);
  }

  .quick-actions button {
    display: inline-flex;
    min-width: 0;
    height: 34px;
    align-items: center;
    justify-content: center;
    gap: 5px;
    padding: 0 8px;
    border: 1px solid var(--primary-light);
    border-radius: 7px;
    background: var(--primary-light);
    color: var(--primary);
    cursor: pointer;
    font-size: 12px;
    font-weight: 550;
    white-space: nowrap;
  }

  .template-actions {
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  }

  .template-actions button {
    height: auto;
    min-height: 42px;
    flex-wrap: wrap;
    padding: 7px 8px;
    white-space: normal;
  }

  .template-actions button span {
    min-width: 0;
  }

  .template-actions button small {
    width: 100%;
    color: var(--text-3);
    font-size: 11px;
  }

  .template-actions button:disabled {
    cursor: not-allowed;
    opacity: .7;
  }

  .progress-hint {
    padding: 7px 18px;
    border-bottom: 1px solid var(--border);
    background: var(--primary-light);
    color: var(--primary);
    font-size: 12px;
    line-height: 1.45;
  }

  .conversation {
    display: flex;
    min-height: 0;
    flex: 1;
    padding: 16px 18px;
    overflow: auto;
  }

  .empty {
    display: grid;
    width: 100%;
    place-content: center;
    justify-items: center;
    gap: 6px;
    color: var(--text-3);
    font-size: 12px;
  }

  .empty strong {
    color: var(--text-2);
    font-size: 13px;
  }

  .message-list {
    display: grid;
    width: 100%;
    align-content: start;
    gap: 12px;
  }

  .message {
    display: grid;
    width: min(100%, 360px);
    gap: 8px;
    padding: 11px 13px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
  }

  .user-message {
    justify-self: end;
    border-color: #d7e4ff;
    background: #eef4ff;
  }

  .assistant-message {
    justify-self: start;
    border-left: 3px solid var(--primary);
  }

  .user-text,
  .md-content {
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
    color: var(--text-1);
    font-size: 13px;
    line-height: 1.6;
  }

  .user-text {
    white-space: pre-wrap;
  }

  .md-content :global(p) {
    margin: 0 0 0.55em;
  }

  .md-content :global(p:last-child) {
    margin-bottom: 0;
  }

  .md-content :global(code) {
    padding: 0.1em 0.35em;
    border-radius: 4px;
    background: rgba(29, 33, 41, .08);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
  }

  .md-content :global(pre) {
    overflow-x: auto;
    margin: 0.5em 0;
    padding: 10px 12px;
    border-radius: 6px;
    background: rgba(29, 33, 41, .06);
  }

  .citations {
    display: grid;
    gap: 4px;
    margin: 2px 0 0;
    padding-left: 18px;
    color: var(--text-3);
    font-size: 12px;
  }

  .citations a {
    color: var(--primary);
    text-decoration: none;
  }

  /* LCA09：引用当前权限四态摘要与报告动作 */
  .citation-states {
    margin: 4px 0 0;
    color: var(--text-3);
    font-size: 11.5px;
  }

  .report-actions {
    display: flex;
    gap: 8px;
    margin-top: 6px;
  }

  .report-action {
    height: 26px;
    padding: 0 10px;
    border: 1px solid var(--border-dark);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-2);
    cursor: pointer;
    font-size: 11.5px;
  }

  .report-action:disabled {
    cursor: not-allowed;
    opacity: .55;
  }

  .tool-trace {
    display: grid;
    gap: 6px;
    color: var(--text-3);
    font-size: 12px;
  }

  .tool-trace summary {
    cursor: pointer;
  }

  .tool-trace code {
    display: inline-flex;
    width: fit-content;
    padding: 2px 6px;
    border-radius: 5px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 11px;
  }

  .typing {
    display: inline-flex;
    height: 18px;
    align-items: center;
    gap: 4px;
    margin: 0;
  }

  .typing span {
    width: 5px;
    height: 5px;
    border-radius: 999px;
    animation: ai-typing 1.1s infinite ease-in-out;
    background: var(--text-3);
  }

  .typing span:nth-child(2) { animation-delay: .15s; }
  .typing span:nth-child(3) { animation-delay: .3s; }

  @keyframes ai-typing {
    0%, 60%, 100% { opacity: .35; transform: translateY(0); }
    30% { opacity: 1; transform: translateY(-2px); }
  }

  .intent-card {
    display: grid;
    width: min(100%, 360px);
    gap: 8px;
    justify-self: start;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 12px;
  }

  .candidate-list {
    display: grid;
    gap: 6px;
  }

  .candidate-list button {
    display: grid;
    gap: 3px;
    min-width: 0;
    padding: 8px 9px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--surface);
    color: var(--text-1);
    cursor: pointer;
    text-align: left;
  }

  .candidate-list small {
    overflow-wrap: anywhere;
    color: var(--text-3);
    line-height: 1.4;
  }

  .composer {
    display: grid;
    gap: 8px;
    padding: 12px 18px 16px;
    border-top: 1px solid var(--border);
    background: var(--surface);
  }

  .allowance-line {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 18px 0;
    color: var(--text-3);
    font-size: 12px;
  }

  .feedback-info {
    display: grid;
    gap: 7px;
    color: var(--text-2);
    font-size: 12px;
    line-height: 1.45;
  }

  .feedback-info input {
    min-width: 0;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-1);
    font: inherit;
  }

  .feedback-link {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--primary);
    cursor: pointer;
    font: inherit;
  }

  .allowance-line {
    flex-wrap: wrap;
  }

  .allowance-line .allowance-low {
    color: var(--error);
    font-weight: 600;
  }

  .allowance-line .allowance-notice {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .allowance-ledger {
    padding: 2px 18px 0;
    color: var(--text-3);
    font-size: 12px;
  }

  .allowance-ledger summary {
    cursor: pointer;
    user-select: none;
  }

  .allowance-ledger ul {
    margin: 4px 0 2px;
    padding: 0 0 0 14px;
    list-style: none;
    max-height: 160px;
    overflow-y: auto;
  }

  .allowance-ledger li {
    display: flex;
    align-items: baseline;
    gap: 6px;
    padding: 2px 0;
  }

  .allowance-buckets .bucket-label {
    flex-shrink: 0;
    color: var(--text-1);
  }

  .allowance-buckets .bucket-meta,
  .allowance-entries .entry-time {
    margin-left: auto;
    flex-shrink: 0;
    font-size: 11px;
  }

  .allowance-entries .entry-kind {
    flex-shrink: 0;
  }

  .allowance-entries .entry-amount {
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
    color: var(--text-1);
  }

  .allowance-ledger .ledger-hint {
    margin: 6px 0;
    line-height: 1.5;
  }

  .send-error {
    margin: 0;
    color: var(--error);
    font-size: 12px;
  }

  .interrupt-banner {
    width: 100%;
    margin: 0;
    padding: 4px 8px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--warning, #b45309) 12%, transparent);
    color: var(--warning, #b45309);
    font-weight: 600;
  }

  .send-error-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 18px;
    border-bottom: 1px solid var(--border);
    background: var(--error-bg);
    flex-shrink: 0;
  }

  .header-error {
    padding: 0;
  }

  .retry-message {
    padding: 4px 10px;
    border: 1px solid var(--error);
    border-radius: 6px;
    background: var(--surface);
    color: var(--error);
    font-size: 12px;
    cursor: pointer;
  }

  textarea {
    width: 100%;
    min-height: 76px;
    resize: vertical;
    padding: 10px 11px;
    border: 1px solid var(--border-dark);
    border-radius: 8px;
    color: var(--text-1);
    font-size: 13px;
    line-height: 1.5;
  }

  textarea:focus {
    border-color: var(--primary);
    outline: none;
    box-shadow: 0 0 0 3px rgba(22, 100, 255, .12);
  }

  .composer-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .mode-btn {
    height: 34px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    cursor: pointer;
  }

  .mode-btn.active {
    border-color: var(--primary);
    color: var(--primary);
    background: rgba(22, 100, 255, .08);
  }

  .primary-btn {
    min-width: 86px;
    height: 34px;
    cursor: pointer;
  }

  .primary-btn:disabled {
    cursor: not-allowed;
    opacity: .55;
  }

  @media (max-width: 760px) {
    .ai-drawer {
      position: fixed;
      inset: 0 0 0 auto;
      width: min(100vw, 420px);
      min-width: 0;
      box-shadow: -20px 0 40px rgba(15, 23, 42, .14);
    }
  }
</style>
