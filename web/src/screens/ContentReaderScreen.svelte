<script lang="ts">
  import { onMount, tick } from "svelte";
  import { researchCitationExcerpt } from "../lib/research-citation";
  import { type ContentPage, type ContentReaderResult } from "../lib/content-reader";
  import { createBrowserContentReader } from "../lib/content-reader-browser";
  import { getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import { saveLegalReference } from "../lib/legal-reference";
  import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota/errors";
  import { contentCatalog } from "../lib/i18n/content";
  import { localeTag } from "../lib/i18n/locale";

  let { slug, publicId, onback }: {
    slug: string;
    publicId: string;
    onback: () => void;
  } = $props();

  const reader = createBrowserContentReader();
  const copy = $derived($contentCatalog.messages.reader);
  const common = $derived($contentCatalog.messages.common);
  const sourceForms: Readonly<Record<string, string | undefined>> = $derived(copy.sourceForms);
  type ReaderFailure = Extract<ContentReaderResult, { ok: false }>["reason"];
  const messages: Partial<Record<ReaderFailure, string>> = $derived(copy.reasons);
  let page = $state<ContentPage | null>(null);
  let reason = $state<ReaderFailure | null>(null);
  let loading = $state(true);
  let researchExcerpt = $state<string | null>(null);
  let selectedLocator = $state<string | null>(null);
  let note = $state("");
  let saveStatus = $state<"idle" | "saving" | "saved" | "denied" | "quota" | "failed">("idle");
  let sequence = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  function clearPage() {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = undefined;
    page = null;
    researchExcerpt = null;
    selectedLocator = null;
    saveStatus = "idle";
  }

  function chooseLocator(locator: string) {
    selectedLocator = locator;
    document.getElementById(`legal-${locator}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function save() {
    const current = page;
    const workspace = getCurrentWorkspace();
    if (!current || !workspace?.dbName || workspace.slug !== slug || !current.canCite) {
      saveStatus = "denied"; return;
    }
    saveStatus = "saving";
    try {
      // Re-open through the caller's content lease before committing a pointer.
      const fresh = await reader.open(current.publicId, workspace.dbName);
      if (!fresh.ok || !fresh.page.canCite || fresh.page.versionId !== current.versionId
        || getCurrentWorkspace()?.dbName !== workspace.dbName) {
        clearPage();
        reason = "content_unavailable";
        saveStatus = "denied"; return;
      }
      await saveLegalReference({ page: fresh.page, locator: selectedLocator, note });
      saveStatus = "saved";
    } catch (error) {
      saveStatus = extractNativeQuotaError(error) ? "quota" : "failed";
    }
  }

  async function load() {
    const current = ++sequence;
    clearPage();
    reason = null;
    loading = true;
    const workspace = getCurrentWorkspace();
    if (!workspace?.dbName || workspace.slug !== slug) {
      await reader.close();
      if (current === sequence) {
        loading = false;
        reason = "workspace_changed";
      }
      return;
    }
    const result: ContentReaderResult = await reader.open(publicId, workspace.dbName);
    if (current !== sequence) return;
    if (getCurrentWorkspace()?.dbName !== workspace.dbName || getCurrentWorkspace()?.slug !== slug) {
      await reader.close();
      loading = false;
      reason = "workspace_changed";
      return;
    }
    loading = false;
    if (!result.ok) {
      reason = result.reason;
      return;
    }
    page = result.page;
    const excerpt = await researchCitationExcerpt(result.page.bodyText, globalThis.location.hash);
    if (current !== sequence) return;
    researchExcerpt = excerpt;
    if (excerpt) {
      await tick();
      if (current === sequence) document.getElementById("research-citation")?.scrollIntoView({ block: "center" });
    }
    const remainingMs = Math.max(0, result.page.authorizedUntilSeconds * 1000 - Date.now());
    expiryTimer = setTimeout(() => {
      if (current !== sequence) return;
      clearPage();
      reason = "session_expired";
      void reader.close();
    }, remainingMs);
  }

  $effect(() => {
    const workspace = getCurrentWorkspace();
    const _slug = slug;
    const _publicId = publicId;
    void workspace?.dbName;
    void workspace?.slug;
    void _slug;
    void _publicId;
    void load();
    return () => {
      sequence++;
      clearPage();
      void reader.close();
    };
  });

  onMount(() => {
    const recheck = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", recheck);
    return () => document.removeEventListener("visibilitychange", recheck);
  });
</script>

<main class="reader" lang={localeTag($contentCatalog.language)}>
  <div class="reader-inner">
    <button class="back" type="button" onclick={onback}>{copy.back}</button>
    <header>
      <span class="eyebrow">{copy.eyebrow}</span>
      <h1 data-source-text={page ? "" : undefined}>{page?.title ?? copy.title}</h1>
      <p>{copy.workspace(slug)}</p>
    </header>

    {#if loading}
      <p class="notice" role="status">{copy.checking}</p>
    {:else if reason}
      <div class="notice denied" role="alert">
        <strong>{copy.denied}</strong>
        <p>{messages[reason] ?? copy.deniedDetail}</p>
        <button type="button" onclick={() => void load()}>{common.reverify}</button>
      </div>
    {:else if page}
      {@const sourceForm = Object.hasOwn(sourceForms, page.sourceForm) ? sourceForms[page.sourceForm] : undefined}
      {#if researchExcerpt}<section id="research-citation" class="body" aria-label={copy.excerpt}><h2>{copy.excerpt}</h2><p data-source-text>{researchExcerpt}</p></section>{/if}
      <section class="metadata" aria-label={copy.metadata}>
        <div><span>{copy.version}</span><strong>{page.versionLabel ?? common.revision(page.revision)} · #{page.revision}</strong></div>
        <div><span>{copy.source}</span><strong>{sourceForm ? sourceForm + " · " : ""}{page.sourceUrl}</strong></div>
        <div><span>{copy.authorization}</span><strong>{copy.authorized}</strong></div>
        <div><span>{copy.pointer}</span><strong>{page.publicId}</strong></div>
      </section>
      <p class="source-text-note">{copy.sourceTextNotice}</p>
      {#if page.articles.length > 0}
        <nav class="locators" aria-label={copy.locators}>
          {#each page.articles as article (article.id)}
            <button data-source-text type="button" onclick={() => chooseLocator(`article:${article.localKey}`)}>{article.label}</button>
          {/each}
        </nav>
        {#each page.articles as article (article.id)}
          <section class="body" id={`legal-article:${article.localKey}`} aria-label={article.label}>
            <h2 data-source-text>{article.label}</h2><p data-source-text>{article.bodyText}</p>
          </section>
        {/each}
      {:else}
        <nav class="locators" aria-label={copy.paragraphs}>
          {#each page.bodyText.split(/\n\s*\n/u).filter(Boolean) as paragraph, index}
            <button type="button" onclick={() => chooseLocator(`paragraph:${index + 1}`)}>{copy.paragraph(index + 1)}</button>
          {/each}
        </nav>
        <article class="body" aria-label={copy.body}>
          {#each page.bodyText.split(/\n\s*\n/u).filter(Boolean) as paragraph, index}
            <p data-source-text id={`legal-paragraph:${index + 1}`}>{paragraph}</p>
          {/each}
        </article>
      {/if}
      <section class="reference" aria-label={copy.referenceRegion}>
        <h2>{copy.saveTitle}</h2>
        <p>{copy.saveHint}</p>
        <p>{copy.locator(selectedLocator ?? common.fullText)}</p>
        <label for="legal-note">{copy.note}</label>
        <textarea id="legal-note" bind:value={note} maxlength="4000" rows="4"></textarea>
        <button type="button" disabled={!page.canCite || saveStatus === "saving"} onclick={() => void save()}>{copy.save}</button>
        {#if !page.canCite}<p role="status">{copy.citationDenied}</p>{/if}
        {#if saveStatus === "saved"}<p role="status">{copy.saved}</p>{/if}
        {#if saveStatus === "denied"}<p role="alert">{copy.saveDenied}</p>{/if}
        {#if saveStatus === "quota"}<p role="alert">{copy.quotaFull}</p>{/if}
        {#if saveStatus === "failed"}<p role="alert">{copy.saveFailed}</p>{/if}
      </section>
    {/if}
  </div>
</main>

<style>
  .reader { min-height: 100vh; overflow: auto; background: var(--bg); padding: 32px 24px 80px; }
  .reader-inner { max-width: 920px; margin: 0 auto; }
  .back { border: 0; background: transparent; color: var(--brand-strong); cursor: pointer; padding: 0 0 22px; font-weight: 650; }
  header { border-bottom: 1px solid var(--border); padding-bottom: 22px; }
  .eyebrow { color: var(--brand-strong); font-size: 12px; font-weight: 700; letter-spacing: .07em; }
  h1 { margin: 12px 0 8px; font-family: var(--font-serif); font-size: clamp(25px, 4vw, 38px); }
  header p { color: var(--text-3); margin: 0; }
  .metadata { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 24px 0; }
  .metadata div { min-width: 0; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); padding: 14px; }
  .metadata span { display: block; color: var(--text-3); font-size: 12px; margin-bottom: 7px; }
  .metadata strong { display: block; overflow-wrap: anywhere; font-size: 14px; font-weight: 600; }
  .body { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.9; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); padding: 28px; }
  .source-text-note { color: var(--text-2); font-size: 13px; }
  .locators { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0; }
  .locators button { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); padding: 7px 10px; cursor: pointer; }
  .reference { margin-top: 24px; padding: 24px; border: 1px solid var(--border); border-radius: 12px; }
  .reference label { display: block; margin-bottom: 8px; }
  .reference textarea { width: 100%; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); padding: 10px; }
  .reference button { margin-top: 10px; border: 0; border-radius: 8px; background: var(--primary); color: white; padding: 10px 16px; }
  .notice { margin: 28px 0; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); padding: 24px; }
  .denied { border-color: var(--error); }
  .denied strong { color: var(--error); }
  .denied button { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); padding: 8px 12px; cursor: pointer; }
  @media (max-width: 640px) { .metadata { grid-template-columns: 1fr; } .reader { padding: 20px 16px 48px; } }
</style>
