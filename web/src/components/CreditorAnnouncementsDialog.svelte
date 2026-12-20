<script lang="ts">
  import { meetingCatalog } from "../lib/i18n/meeting";
  import { localeTag } from "../lib/i18n/locale";
  import { untrack } from "svelte";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import { Copy, ExternalLink, Megaphone, Pin, Plus, RefreshCw, X } from "@lucide/svelte";
  import {
    ANNOUNCEMENT_CATEGORIES,
    creditorAnnouncementsPath,
    defaultAnnouncementRevisionCategory,
    type CreditorAnnouncementChange,
    type CreditorAnnouncementInput,
    type CreditorCaseProgress,
    type ManagedCreditorAnnouncement,
  } from "@surreal-ck/shared/creditor-announcements";
  import { Button } from "$lib/components/ui/button";
  import * as Dialog from "$lib/components/ui/dialog";
  import { createCreditorAnnouncementsApi } from "../lib/creditor-announcements-api";
  import CreditorAnnouncementArticle from "./CreditorAnnouncementArticle.svelte";
  import CreditorCaseProgressCard from "./CreditorCaseProgressCard.svelte";

  let { slug, onclose, initialDraft, layout = "modal" }: {
    slug: string;
    onclose: () => void;
    layout?: "modal" | "page";
    initialDraft?: Partial<CreditorAnnouncementInput>;
  } = $props();
  const api = $derived(createCreditorAnnouncementsApi(slug));
  const publicPath = $derived(creditorAnnouncementsPath(slug));
  const copy = $derived($meetingCatalog.messages.announcements);
  const language = $derived($meetingCatalog.language);

  function formValues(row?: Partial<CreditorAnnouncementInput> | null) {
    return {
      title: row?.title ?? "",
      category: row?.category ?? "acceptance",
      case_name: row?.case_name ?? "",
      debtor_name: row?.debtor_name ?? "",
      body_markdown: row?.body_markdown ?? "",
      filing_deadline: row?.filing_deadline ?? "",
      meeting_preview: row?.meeting_preview ?? "",
      contact_info: row?.contact_info ?? "",
    };
  }

  let rows = $state<ManagedCreditorAnnouncement[]>([]);
  let selected = $state<ManagedCreditorAnnouncement | null>(null);
  let progress = $state<CreditorCaseProgress | null>(null);
  let form = $state(formValues());
  let savedForm = $state(JSON.stringify(formValues()));
  let revising = $state(false);
  let previewing = $state(false);
  let loading = $state(true);
  let saving = $state(false);
  let listError = $state("");
  let progressError = $state("");
  let loadedForDb = $state("");
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  let error = $state("");
  let notice = $state<keyof typeof feedback | "">("");
  const feedback = $derived({ preFilled: copy.preFilled, saved: copy.saved, revised: copy.revised, copied: copy.copied,
    published: copy.published, draftArchived: copy.draftArchived, unpinned: copy.unpinned, pinDone: copy.pinDone,
    unpublished: copy.unpublished, archived: copy.archived });

  const busy = $derived(loading || saving);
  const editing = $derived(selected === null || selected.status === "draft" || revising);
  const dirty = $derived(JSON.stringify(form) !== savedForm);
  const content: CreditorAnnouncementInput = $derived({
    title: form.title.trim(),
    category: form.category,
    case_name: form.case_name.trim(),
    debtor_name: form.debtor_name.trim(),
    body_markdown: form.body_markdown.trim(),
    filing_deadline: form.filing_deadline || null,
    meeting_preview: form.meeting_preview.trim() || null,
    contact_info: form.contact_info.trim() || null,
  });
  const valid = $derived(Boolean(content.title && content.case_name && content.debtor_name && content.body_markdown));

  function select(row: ManagedCreditorAnnouncement | null) {
    selected = row;
    form = formValues(row);
    savedForm = JSON.stringify(form);
    revising = false;
    previewing = false;
    error = "";
  }

  function startRevision(row: ManagedCreditorAnnouncement) {
    select(row);
    revising = true;
    form.category = defaultAnnouncementRevisionCategory(row.category);
  }

  let appliedInitialDraft = false;

  async function load(selectSaved = false) {
    const targetDb = workspaceDb;
    if (!saving) loading = true;
    listError = "";
    progressError = "";
    const [list, latest] = await Promise.allSettled([api.list(), layout === "page" ? null : api.progress()]);
    if (list.status === "fulfilled") {
      if (workspaceDb === targetDb) loadedForDb = targetDb;
      rows = list.value;
      if (initialDraft && !appliedInitialDraft) {
        appliedInitialDraft = true;
        const reference = rows[0];
        selected = null;
        revising = false;
        previewing = false;
        form = formValues({
          case_name: reference?.case_name ?? "",
          debtor_name: reference?.debtor_name ?? "",
          contact_info: reference?.contact_info ?? "",
          ...initialDraft,
        });
        savedForm = JSON.stringify(formValues());
        notice = "preFilled";
      } else if (selectSaved) {
        select(rows.find((row) => row.id === selected?.id) ?? rows[0] ?? null);
      }
    } else {
      listError = language === "zh" && list.reason instanceof Error ? list.reason.message : copy.listError;
    }
    if (latest.status === "fulfilled") progress = latest.value;
    else progressError = language === "zh" && latest.reason instanceof Error ? latest.reason.message : copy.progressError;
    loading = false;
  }

  async function mutate(run: () => Promise<ManagedCreditorAnnouncement>, message: keyof typeof feedback) {
    if (busy) return;
    saving = true;
    error = "";
    notice = "";
    const previous = selected;
    try {
      const row = await run();
      rows = [row, ...rows.filter((item) => item.id !== row.id).map((item) => (
        revising && item.id === previous?.id ? { ...item, status: "archived" as const, pinned: false } : item
      ))];
      await load();
      select(row);
      notice = message;
    } catch (cause) {
      error = language === "zh" && cause instanceof Error ? cause.message : copy.actionError;
    } finally {
      saving = false;
    }
  }

  function change(row: ManagedCreditorAnnouncement, action: CreditorAnnouncementChange, message: keyof typeof feedback) {
    return mutate(() => api.change(row, action), message);
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !editing || !valid) return;
    if (!selected) return mutate(() => api.create(content), "saved");
    return revising ? change(selected, { action: "revise", content }, "revised")
      : change(selected, { action: "edit", content }, "saved");
  }

  async function copyLink() {
    error = "";
    try {
      await navigator.clipboard.writeText(new URL(publicPath, location.origin).href);
      notice = "copied";
    } catch {
      error = copy.copyFailed;
    }
  }

  function refresh() {
    if (!dirty || window.confirm(copy.confirmRefresh)) void load(true);
  }

  $effect(() => {
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      if (loadedForDb === db || dirty || saving) return;
      void load(true);
    });
  });
</script>

{#snippet announcementsBody()}
    <div class="toolbar">
      <Button href={publicPath} variant="outline" target="_blank" rel="noopener noreferrer"><ExternalLink />{copy.openPublic}</Button>
      <Button variant="outline" onclick={() => void copyLink()}><Copy />{copy.copyLink}</Button>
      <Button variant="ghost" disabled={busy} onclick={refresh}><RefreshCw />{copy.refresh}</Button>
    </div>

    {#if layout !== "page"}
      <CreditorCaseProgressCard {progress} {loading} error={progressError} />
    {/if}

    <div class="editor">
      <section class="catalog" aria-label={copy.list}>
        <Button disabled={busy} onclick={() => select(null)}><Plus />{copy.newDraft}</Button>
        {#if listError}<p role="alert" class="error">{listError}</p>{/if}
        {#if !loading && !listError && rows.length === 0}<p class="muted">{copy.empty}</p>{/if}
        <ul>
          {#each rows as row (row.id)}
            <li>
              <button type="button" class="entry" aria-current={selected?.id === row.id ? "true" : undefined}
                disabled={busy} onclick={() => select(row)}>
                <strong>{row.title}</strong>
                <span>
                  {copy.statuses[row.status]} · {copy.version(row.version)}
                  {#if row.pinned}<Pin size={12} aria-label={copy.pinned} />{/if}
                </span>
              </button>
            </li>
          {/each}
        </ul>
      </section>

      <form class="workspace" aria-busy={saving} data-refresh-busy={saving ? "true" : undefined} data-unsaved={dirty ? "true" : undefined} onsubmit={save}>
        {#if editing && !previewing}
          <fieldset disabled={busy}>
            <h3>{revising ? copy.newCorrection : selected ? copy.editDraft : copy.newDraft}</h3>
            <label>{copy.title} <input required maxlength={200} bind:value={form.title} /></label>
            <div class="fields">
              <label>{copy.category}
                <select bind:value={form.category} disabled={revising}>
                  {#each ANNOUNCEMENT_CATEGORIES as category}
                    <option value={category}>{copy.categories[category]}</option>
                  {/each}
                </select>
              </label>
              <label>{copy.deadline} <input type="date" bind:value={form.filing_deadline} /></label>
              <label>{copy.caseName} <input required maxlength={200} bind:value={form.case_name} /></label>
              <label>{copy.debtor} <input required maxlength={200} bind:value={form.debtor_name} /></label>
            </div>
            <label>{copy.body} <textarea required rows={7} maxlength={24000} bind:value={form.body_markdown}></textarea></label>
            <label>{copy.meetingOptional}
              <textarea rows={3} maxlength={2000} bind:value={form.meeting_preview} placeholder={copy.meetingPlaceholder}></textarea>
            </label>
            <label>{copy.contactOptional} <textarea rows={2} maxlength={1000} bind:value={form.contact_info}></textarea></label>
            <p class="muted">{copy.privacy}</p>
          </fieldset>
        {:else}
          {#if previewing}<h3>{copy.previewTitle}</h3>{/if}
          <CreditorAnnouncementArticle {copy} announcement={{
            ...content,
            published_at: revising ? null : selected?.published_at ?? null,
            pinned: selected?.pinned ?? false,
            version: (selected?.version ?? 1) + (revising ? 1 : 0),
          }} />
        {/if}

        {#if error}<p role="alert" class="error">{error}</p>{/if}
        {#if notice}<p role="status" class="notice">{feedback[notice]}</p>{/if}
        <div class="toolbar">
          {#if editing}
            <Button variant="outline" disabled={busy} onclick={() => (previewing = !previewing)}>
              {previewing ? copy.backToEdit : copy.preview}
            </Button>
            <Button type="submit" class="min-w-24" disabled={busy || !valid}>
              {saving ? (revising ? copy.publishing : copy.working) : (revising ? copy.publishCorrection : copy.saveDraft)}
            </Button>
            {#if revising && selected}
              {@const original = selected}
              <Button variant="ghost" disabled={busy} onclick={() => select(original)}>{copy.cancelCorrection}</Button>
            {:else if selected?.status === "draft"}
              {@const draft = selected}
              <Button variant="outline" disabled={busy || dirty}
                onclick={() => void change(draft, { action: "publish" }, "published")}>{copy.publish}</Button>
              <Button variant="ghost" disabled={busy || dirty}
                onclick={() => void change(draft, { action: "archive" }, "draftArchived")}>{copy.archive}</Button>
              {#if dirty}<span class="muted">{copy.saveBeforePublish}</span>{/if}
            {/if}
          {:else if selected?.status === "published"}
            {@const published = selected}
            <Button disabled={busy} onclick={() => startRevision(published)}>{copy.draftCorrection}</Button>
            <Button variant="outline" disabled={busy} onclick={() => void change(
              published, { action: "pin", pinned: !published.pinned }, published.pinned ? "unpinned" : "pinDone",
            )}>{published.pinned ? copy.unpin : copy.pin}</Button>
            <Button variant="outline" disabled={busy}
              onclick={() => void change(published, { action: "unpublish" }, "unpublished")}>{copy.unpublish}</Button>
            <Button variant="ghost" disabled={busy}
              onclick={() => void change(published, { action: "archive" }, "archived")}>{copy.archive}</Button>
          {/if}
        </div>
      </form>
    </div>
{/snippet}

{#if layout === "page"}
  <section class="announcements-page" lang={localeTag(language)} aria-labelledby="creditor-announcements-page-title">
    <header class="header">
      <div class="heading">
        <Megaphone size={22} aria-hidden="true" />
        <h2 id="creditor-announcements-page-title">{copy.heading}</h2>
      </div>
    </header>
    <p class="page-description">{copy.publicDescription}</p>
    {@render announcementsBody()}
  </section>
{:else}
<Dialog.Root open={true} onOpenChange={(open) => { if (!open && !saving) onclose(); }}>
  <Dialog.Content class="creditor-announcements-dialog" lang={localeTag(language)} showCloseButton={false}
    escapeKeydownBehavior={saving ? "ignore" : "close"}
    interactOutsideBehavior={saving ? "ignore" : "close"}>
    <header class="header">
      <div class="heading">
        <Megaphone size={22} aria-hidden="true" />
        <Dialog.Title>{copy.heading}</Dialog.Title>
      </div>
      <Button variant="ghost" size="icon-sm" aria-label={copy.close} disabled={saving} onclick={onclose}><X /></Button>
    </header>
    <Dialog.Description>{copy.publicDescription}</Dialog.Description>

    {@render announcementsBody()}
  </Dialog.Content>
</Dialog.Root>
{/if}

<style>
  .announcements-page {
    display: grid;
    gap: 12px;
    padding: clamp(13px, 3vw, 22px);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    background: var(--surface-2);
    --notice-surface: var(--background);
    --notice-subtle: var(--muted);
    --notice-ink: var(--foreground);
    --notice-border: var(--border);
    --notice-muted: var(--muted-foreground);
  }
  .announcements-page h2 { margin: 0; font-size: var(--fs-lg); }
  .page-description { margin: 0; color: var(--text-2); font-size: var(--fs-sm); }
  :global([data-slot="dialog-content"].creditor-announcements-dialog) {
    max-width: min(100% - 1.5rem, 65rem);
    max-height: calc(100dvh - 1.5rem);
    overflow-y: auto;
    padding: clamp(13px, 3vw, 22px);
    --notice-surface: var(--background);
    --notice-subtle: var(--muted);
    --notice-ink: var(--foreground);
    --notice-border: var(--border);
    --notice-muted: var(--muted-foreground);
  }
  .header, .heading, .toolbar { display: flex; align-items: center; gap: 8px; }
  .header { justify-content: space-between; }
  .heading :global(svg) { color: #31638f; }
  .toolbar { flex-wrap: wrap; }
  .editor { display: grid; grid-template-columns: minmax(165px, 0.75fr) minmax(0, 2fr); gap: 15px; align-items: start; }
  .catalog { display: grid; gap: 8px; min-width: 0; }
  .catalog :global([data-slot="button"]) { justify-self: start; }
  .catalog ul { display: grid; gap: 5px; max-height: 360px; overflow: auto; }
  .entry {
    width: 100%;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .entry[aria-current="true"] { background: var(--muted); border-color: #759ab9; }
  .entry span { display: flex; gap: 4px; align-items: center; margin-top: 2px; color: var(--muted-foreground); font-size: 0.78rem; }
  .workspace, fieldset { display: grid; min-width: 0; gap: 10px; }
  .workspace {
    padding: 14px;
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: 11px;
  }
  h3 { font-size: 0.95rem; font-weight: 680; }
  .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; }
  label { display: grid; gap: 4px; min-width: 0; font-weight: 550; }
  input, select, textarea {
    width: 100%;
    min-width: 0;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: 6px;
    font: inherit;
    font-weight: 400;
  }
  textarea { resize: vertical; }
  .muted { color: var(--muted-foreground); font-size: 0.82rem; }
  .error { color: var(--destructive); }
  .notice { color: #267454; }
  @media (max-width: 650px) {
    .editor { grid-template-columns: minmax(0, 1fr); }
    .catalog ul { max-height: 145px; }
  }
  @media (max-width: 400px) { .fields { grid-template-columns: minmax(0, 1fr); } }
</style>
