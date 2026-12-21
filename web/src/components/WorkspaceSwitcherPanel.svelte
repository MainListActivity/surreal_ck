<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { AlertCircle, Check, LoaderCircle, Plus } from "@lucide/svelte";
  import LazyScreen from "./LazyScreen.svelte";
  import WorkspaceLanguagePicker from "./WorkspaceLanguagePicker.svelte";
  import InviteVerificationHint from "./InviteVerificationHint.svelte";
  import WorkspaceChoiceRows from "./WorkspaceChoiceRows.svelte";
  import { localeTag } from "../lib/i18n/locale";
  import { issueText, workspaceCatalog, workspaceError } from "../lib/i18n/workspace";
  import { getConnectionState, getEnteredWorkspace } from "../lib/workspace-store.svelte";
  import { loadWorkspaces, switchWorkspace } from "../lib/switch-workspace.svelte";
  import {
    createSwitchWorkspacePanelController,
    initialSwitchWorkspacePanelState,
  } from "../lib/switch-workspace-panel";

  let {
    open = $bindable(false),
    oncreate,
  }: {
    open?: boolean;
    oncreate?: () => void;
  } = $props();

  const controller = createSwitchWorkspacePanelController({
    loadWorkspaces,
    switchWorkspace,
    onCreated: () => oncreate?.(),
  });

  let panel = $state(initialSwitchWorkspacePanelState());

  const connectionState = $derived(getConnectionState());
  const copy = $derived($workspaceCatalog.messages);
  const language = $derived($workspaceCatalog.language);
  const errorText = $derived(panel.error ? issueText(panel.error, language, copy) : "");
  const current = $derived(getEnteredWorkspace());
  let loadGeneration = 0;

  $effect(() => {
    if (panel.open !== open) panel = { ...panel, open };
  });

  // The initial membership list is already consumed by workspace bootstrap.
  // Opening the picker is the first time this second list is needed.
  let listState = $state<"idle" | "pending" | "ready" | "failed">("idle");
  $effect(() => {
    if (!open) return;
    untrack(() => {
      if (listState === "idle" || listState === "failed") void reload();
    });
  });
  onDestroy(() => { loadGeneration++; });

  function publish(next: typeof panel): void {
    panel = next;
    open = next.open;
  }

  async function reload(): Promise<void> {
    const generation = ++loadGeneration;
    listState = "pending";
    panel = { ...panel, error: null };
    try {
      const loaded = await controller.reload(panel);
      if (generation !== loadGeneration) return;
      // The user may have opened the panel while the membership request was pending.
      panel = { ...panel, workspaces: loaded.workspaces, canCreate: loaded.canCreate };
      listState = "ready";
    } catch (error) {
      if (generation !== loadGeneration) return;
      listState = "failed";
      panel = { ...panel, error: workspaceError("listFailed", error) };
    }
  }

  async function choose(slug: string): Promise<void> {
    if (panel.switching) return;
    const generation = ++loadGeneration;
    publish({ ...panel, switching: slug, error: null });
    try {
      const next = await controller.choose(panel, slug);
      if (generation === loadGeneration) publish(next);
    } catch (error) {
      if (generation !== loadGeneration) return;
      publish({
        ...panel,
        switching: null,
        error: workspaceError("switchFailed", error),
      });
    }
  }

  function startCreate(): void {
    publish(controller.startCreate(panel));
  }

  function cancelCreate(): void {
    publish(controller.cancelCreate(panel));
  }

  async function handleCreated(): Promise<void> {
    publish(await controller.handleCreated(panel));
  }

</script>

<section class="workspace-switcher-panel" class:open={panel.open} inert={!panel.open} aria-hidden={!panel.open} lang={localeTag(language)} aria-label={copy.switchWorkspace}>
  <div class="panel-inner">
    <div class="panel-status">
      <span
        class="conn"
        data-state={connectionState}
        title={connectionState}
        aria-label={copy.connection(connectionState)}
      ></span>
      <span class="current-workspace">{current?.name || current?.slug || copy.chooseWorkspace}</span>
      {#if panel.open}<WorkspaceLanguagePicker />{/if}
    </div>

    {#if errorText}
      <p class="error" role="alert"><AlertCircle size={14} />{errorText}</p>
    {/if}

    {#if panel.open}<InviteVerificationHint {language} />{/if}
    <div class="workspace-list">
      {#if listState === "pending"}
        <p role="status">{copy.loadingWorkspaces}</p>
      {:else if listState === "ready"}
        <WorkspaceChoiceRows workspaces={panel.workspaces} labels={copy} {current} switching={panel.switching} onchoose={(slug) => void choose(slug)}>
          {#snippet activeMark()}<Check size={14} />{/snippet}
          {#snippet loadingMark()}<LoaderCircle size={14} />{/snippet}
        </WorkspaceChoiceRows>
      {/if}
    </div>

    {#if panel.canCreate}
      <button type="button" class="create-row" onclick={startCreate}>
        <Plus size={14} />
        <span>{copy.newWorkspace}</span>
      </button>
    {/if}
  </div>
</section>

{#if panel.dialogOpen}
  <LazyScreen load={() => import("./CreateWorkspaceDialog.svelte")}>
    {#snippet children(CreateWorkspaceDialog)}
      <CreateWorkspaceDialog onclose={cancelCreate} oncreated={() => void handleCreated()} />
    {/snippet}
  </LazyScreen>
{/if}

<style>
  .workspace-switcher-panel {
    flex-shrink: 0;
    max-height: 0;
    overflow: hidden;
    border-top: 1px solid transparent;
    background: var(--surface);
    transition: max-height .18s ease, border-color .18s ease;
  }

  .workspace-switcher-panel.open {
    max-height: 260px;
    border-top-color: var(--border);
  }

  .panel-inner {
    padding: 8px 12px 10px;
  }

  .panel-status {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 2px 2px 7px;
    color: var(--text-3);
    font-size: 11px;
  }

  .conn {
    width: 7px;
    height: 7px;
    flex-shrink: 0;
    border-radius: 50%;
    background: #98a2b3;
  }

  .current-workspace {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .conn[data-state="open"] {
    background: var(--success);
  }

  .conn[data-state="closing"] {
    background: var(--warning);
  }

  .conn[data-state="closed"] {
    background: var(--error);
  }

  .workspace-list {
    max-height: 176px;
    overflow-y: auto;
  }

  .workspace-list [role="status"] {
    margin: 8px;
    color: var(--text-2);
    font-size: 13px;
  }

  .create-row {
    display: flex;
    width: 100%;
    align-items: center;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-2);
    text-align: left;
    cursor: pointer;
  }

  .create-row:hover {
    background: var(--bg);
  }

  .create-row {
    gap: 7px;
    margin-top: 6px;
    padding: 8px;
    border-top: 1px solid var(--border);
    border-radius: 0;
    color: var(--primary);
    font-size: 12px;
    font-weight: 650;
  }

  .error {
    margin: 0;
    padding: 7px 8px;
    font-size: 12px;
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--error);
  }

</style>
