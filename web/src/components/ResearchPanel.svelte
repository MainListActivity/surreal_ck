<svelte:options runes={true} />

<!--
  RR-012 人工检索 panel：query / resourceType 展示、手动粘贴证据篮、
  资源草稿编辑、SSE 保存进度与失败保留、完成检索。
  状态机在 lib/research-panel.ts（纯逻辑，单测覆盖），组件只做渲染与事件转发。
-->
<script lang="ts">
  import { aiCatalog } from "../lib/i18n/ai";
  import { waitUntilVisible } from "../lib/idle-refresh";
  import { onMount } from "svelte";
  import { Search } from "@lucide/svelte";
  import { createResearchPanelSession, type ResearchPanelState } from "../lib/research-panel";
  import { createResearchSaveClient } from "../lib/research-save-client";
  import {
    linkResourceToRecord,
    listResourcesForRecord,
    unlinkResourceFromRecord,
  } from "../lib/resource-record-associations";
  import { getSurreal } from "../lib/surreal";

  const copy = $derived($aiCatalog.messages);

  type Props = {
    sessionId: string;
    runId?: string;
    query: string;
    resourceType: string;
    recordId?: string;
    /** 完成检索：置 research_session completed + resume workflow（由 AiDrawer 注入）。 */
    finish: (input: { sessionId: string; runId?: string; resourceIds: string[] }) => Promise<void>;
  };

  let { sessionId, runId, query, resourceType, recordId, finish }: Props = $props();

  const lifetime = new AbortController();
  const saveClient = createResearchSaveClient();
  // 一个 panel 实例对应一个 manual-research intent（AiDrawer 按 messageId-kind key），
  // 会话上下文取挂载时的 props 即可——这些值在 intent 生命周期内不变。
  // svelte-ignore state_referenced_locally
  const panel = createResearchPanelSession({
    context: { sessionId, runId, query, resourceType, recordId },
    saveAction: (request, onEvent) => saveClient.save(request, onEvent),
    statusAction: async (input) => {
      await waitUntilVisible(lifetime.signal);
      return saveClient.saveStatus(input);
    },
    associationAction: (input) => linkResourceToRecord(getSurreal(), input.resourceId, input.recordId),
    loadAssociationsAction: (selectedRecordId) => listResourcesForRecord(getSurreal(), selectedRecordId),
    unlinkAction: (linkId) => unlinkResourceFromRecord(getSurreal(), linkId),
    finishAction: (input) => finish(input),
    onChange(next) {
      panelState = next;
    },
  });

  let panelState: ResearchPanelState = $state(panel.snapshot());

  let evidenceText = $state("");
  let evidenceUrl = $state("");
  let evidenceTitle = $state("");
  let tagsText = $state("");

  onMount(() => {
    void panel.loadAssociations();
    return () => lifetime.abort();
  });

  const progressLabel: Record<string, string> = $derived({
    validating: copy.validating,
    embedding: copy.embedding,
    persisting: copy.persisting,
    "session-updated": copy.sessionUpdated,
    verifying: copy.verifying,
  });

  function addEvidence(): void {
    panel.addEvidence({ text: evidenceText, sourceUrl: evidenceUrl, sourceTitle: evidenceTitle });
    evidenceText = "";
  }

  function syncTags(): void {
    panel.updateDraft({
      tags: tagsText.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
    });
  }

  async function save(): Promise<void> {
    syncTags();
    await panel.save();
    if (!panel.snapshot().saveError) tagsText = "";
  }
</script>

<section class="research-panel" aria-label={copy.manualResearch}>
  <header>
    <Search size={14} />
    <div class="head-copy">
      <strong>{copy.manualResearchQuery(panelState.context.query)}</strong>
      <small>{copy.savedResources(panelState.savedResourceIds.length)}</small>
    </div>
  </header>

  <div class="block">
    <span class="block-title">{copy.basket}</span>
    {#if panelState.evidence.length}
      <ul class="evidence-list">
        {#each panelState.evidence as item (item.order)}
          <li>
            <p>{item.text}</p>
            {#if item.sourceTitle || item.sourceUrl}
              <small>{item.sourceTitle ?? ""} {item.sourceUrl ?? ""}</small>
            {/if}
            <button type="button" class="link-btn" onclick={() => panel.removeEvidence(item.order)}>{copy.remove}</button>
          </li>
        {/each}
      </ul>
    {/if}
    <textarea rows="3" placeholder={copy.pasteEvidence} aria-label={copy.pasteEvidence} bind:value={evidenceText}></textarea>
    <div class="field-row">
      <input type="url" placeholder={copy.evidenceUrl} aria-label={copy.evidenceUrl} bind:value={evidenceUrl} />
      <input type="text" placeholder={copy.evidenceTitle} aria-label={copy.evidenceTitle} bind:value={evidenceTitle} />
    </div>
    <button type="button" class="secondary-btn" disabled={!evidenceText.trim()} onclick={addEvidence}>
      {copy.addEvidence}
    </button>
  </div>

  {#if panelState.context.recordId}
    <div class="block">
      <span class="block-title">{copy.linkedRecordSources}</span>
      {#if panelState.relatedResources.length}
        <ul class="evidence-list">
          {#each panelState.relatedResources as resource (resource.linkId)}
            <li>
              {#if resource.sourceUrl}
                <a href={resource.sourceUrl} target="_blank" rel="noreferrer">{resource.title}</a>
              {:else}
                <strong>{resource.title}</strong>
              {/if}
              <p>{resource.summary}</p>
              <button type="button" class="link-btn" onclick={() => void panel.unlink(resource.linkId)}>
                {copy.unlink}
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <small>{copy.noLinked}</small>
      {/if}
    </div>
  {/if}

  <div class="block">
    <span class="block-title">{copy.linkedSources}</span>
    <div class="field-row">
      <select
        aria-label={copy.resourceType}
        value={panelState.draft.resourceType}
        onchange={(event) => panel.updateDraft({ resourceType: (event.currentTarget as HTMLSelectElement).value })}
      >
        <option value="generic_note">{copy.note}</option>
        <option value="web_article">{copy.webArticle}</option>
      </select>
      <input
        type="text"
        placeholder={copy.resourceTitle}
        aria-label={copy.resourceTitle}
        value={panelState.draft.title}
        oninput={(event) => panel.updateDraft({ title: (event.currentTarget as HTMLInputElement).value })}
      />
    </div>
    <textarea
      rows="3"
      placeholder={copy.abstract}
      aria-label={copy.abstract}
      value={panelState.draft.summary}
      oninput={(event) => panel.updateDraft({ summary: (event.currentTarget as HTMLTextAreaElement).value })}
    ></textarea>
    <div class="field-row">
      <input
        type="url"
        placeholder={copy.resourceUrl}
        aria-label={copy.resourceUrl}
        value={panelState.draft.sourceUrl}
        oninput={(event) => panel.updateDraft({ sourceUrl: (event.currentTarget as HTMLInputElement).value })}
      />
      <input
        type="text"
        placeholder={copy.resourceSourceTitle}
        aria-label={copy.resourceSourceTitle}
        value={panelState.draft.sourceTitle}
        oninput={(event) => panel.updateDraft({ sourceTitle: (event.currentTarget as HTMLInputElement).value })}
      />
    </div>
    <input type="text" placeholder={copy.tags} aria-label={copy.tags} bind:value={tagsText} onblur={syncTags} />
  </div>

  {#if panelState.saveProgress !== "idle"}
    <p class="progress" aria-live="polite">{progressLabel[panelState.saveProgress] ?? copy.saving}</p>
  {/if}
  {#if panelState.saveError}
    <p class="error" role="alert">{copy.researchSaveError(panelState.saveError.message)}</p>
  {/if}
  {#if panelState.verifyStalled}
    <button type="button" class="secondary-btn" onclick={() => void panel.retryVerification()}>
      {copy.retryVerification}
    </button>
  {/if}
  {#if panelState.finishError}
    <p class="error" role="alert">{copy.researchFinishError(panelState.finishError)}</p>
  {/if}
  {#if panelState.associationError}
    <p class="error" role="alert">{copy.associationError(panelState.associationError)}</p>
  {/if}
  {#if panelState.finished}
    <p class="progress">{copy.researchComplete}</p>
  {/if}

  <footer>
    <button type="button" class="secondary-btn" disabled={!panelState.canSave} onclick={() => void save()}>
      {panelState.saveProgress === "idle" ? copy.saveResource : copy.saving}
    </button>
    <button type="button" class="primary-btn" disabled={!panelState.canFinish} onclick={() => void panel.finish()}>
      {copy.finishResearch}
    </button>
  </footer>
</section>

<style>
  .research-panel {
    display: grid;
    gap: 10px;
    font-size: 12px;
  }

  header {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text-2);
  }

  .head-copy {
    display: grid;
    min-width: 0;
    gap: 2px;
  }

  .head-copy strong {
    overflow: hidden;
    color: var(--text-1);
    font-size: 12.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .head-copy small {
    color: var(--text-3);
  }

  .block {
    display: grid;
    gap: 6px;
  }

  .block-title {
    color: var(--text-3);
    font-weight: 600;
  }

  .evidence-list {
    display: grid;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .evidence-list li {
    display: grid;
    gap: 3px;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
  }

  .evidence-list p {
    margin: 0;
    overflow-wrap: anywhere;
    color: var(--text-1);
    line-height: 1.5;
  }

  .evidence-list small {
    overflow-wrap: anywhere;
    color: var(--text-3);
  }

  .link-btn {
    justify-self: end;
    padding: 0;
    border: 0;
    background: none;
    color: var(--primary);
    cursor: pointer;
    font-size: 11px;
  }

  .field-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }

  textarea,
  input,
  select {
    width: 100%;
    padding: 7px 9px;
    border: 1px solid var(--border-dark);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-1);
    font-size: 12px;
    line-height: 1.5;
  }

  textarea {
    resize: vertical;
  }

  .progress {
    margin: 0;
    color: var(--primary);
  }

  .error {
    margin: 0;
    color: var(--error);
  }

  footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .secondary-btn {
    height: 30px;
    padding: 0 12px;
    border: 1px solid var(--border-dark);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-2);
    cursor: pointer;
  }

  .primary-btn {
    height: 30px;
    padding: 0 12px;
    cursor: pointer;
  }

  .secondary-btn:disabled,
  .primary-btn:disabled {
    cursor: not-allowed;
    opacity: .55;
  }
</style>
