<script lang="ts">
  import { onMount } from "svelte";
  import { FileText, Megaphone, Printer } from "@lucide/svelte";
  import {
    ANNOUNCEMENT_CATEGORIES,
    ANNOUNCEMENT_CATEGORY_LABELS,
    type AnnouncementCategory,
    type PublishedCreditorAnnouncement,
  } from "@surreal-ck/shared/creditor-announcements";
  import CreditorAnnouncementArticle from "../components/CreditorAnnouncementArticle.svelte";
  import { fetchPublicAnnouncements } from "../lib/creditor-announcements-api";

  let { slug }: { slug: string } = $props();
  let notices = $state<PublishedCreditorAnnouncement[]>([]);
  let selectedCategory = $state<"all" | AnnouncementCategory>("all");
  let loading = $state(true);
  let error = $state("");
  const request = new AbortController();

  const filteredNotices = $derived(
    selectedCategory === "all"
      ? notices
      : notices.filter((item) => item.category === selectedCategory),
  );

  function countForCategory(category: AnnouncementCategory): number {
    return notices.filter((item) => item.category === category).length;
  }

  function printAnnouncements() {
    window.print();
  }

  async function load() {
    loading = true;
    error = "";
    try {
      notices = await fetchPublicAnnouncements(slug, request.signal);
    } catch (cause) {
      if (!request.signal.aborted) error = cause instanceof Error ? cause.message : "公告暂时无法加载，请稍后再试";
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void load();
    return () => request.abort();
  });
</script>

<main class="public-announcements" lang="zh-CN">
  <header class="hero">
    <div class="hero-inner">
      <span class="mark"><Megaphone size={24} aria-hidden="true" /></span>
      <div>
        {#if notices[0]}<p class="kicker">债权人公告</p>{/if}
        <h1>{notices[0]?.case_name ?? "债权人公告"}</h1>
        {#if notices[0]}<p class="debtor">债务人　{notices[0].debtor_name}</p>{/if}
      </div>
    </div>
  </header>

  <div class="content" aria-busy={loading}>
    {#if loading}
      <div class="empty" role="status">正在加载案件公告…</div>
    {:else if error}
      <div class="empty" role="alert">
        <p>{error}</p>
        <button type="button" class="retry-btn" onclick={() => void load()}>重新加载</button>
      </div>
    {:else if notices.length === 0}
      <div class="empty">
        <FileText size={26} aria-hidden="true" />
        <p>暂无已发布的债权人公告。</p>
      </div>
    {:else}
      <div class="toolbar no-print">
        <div class="filters" role="group" aria-label="按公告分类筛选">
          <button
            type="button"
            class="filter-pill"
            aria-pressed={selectedCategory === "all"}
            onclick={() => (selectedCategory = "all")}
          >
            全部（{notices.length}）
          </button>
          {#each ANNOUNCEMENT_CATEGORIES as category (category)}
            {@const count = countForCategory(category)}
            <button
              type="button"
              class="filter-pill"
              data-category={category}
              aria-pressed={selectedCategory === category}
              onclick={() => (selectedCategory = category)}
            >
              {ANNOUNCEMENT_CATEGORY_LABELS[category]}（{count}）
            </button>
          {/each}
        </div>
        <button type="button" class="print-btn" onclick={printAnnouncements}>
          <Printer size={16} aria-hidden="true" /> 打印 / 导出 PDF
        </button>
      </div>

      {#if filteredNotices.length === 0}
        <div class="empty">
          <FileText size={26} aria-hidden="true" />
          <p>当前分类下暂无已发布的{selectedCategory === "all" ? "" : ANNOUNCEMENT_CATEGORY_LABELS[selectedCategory]}。</p>
        </div>
      {:else}
        <section class="list" aria-label="已发布公告">
          {#each filteredNotices as announcement}
            <CreditorAnnouncementArticle {announcement} />
          {/each}
        </section>
      {/if}
    {/if}
  </div>
</main>

<style>
  .public-announcements {
    min-height: 100dvh;
    background: #edf2f8;
    color: #172a40;
    padding-bottom: 62px;
  }
  .hero { background: #142e49; color: #fff; }
  .hero-inner {
    max-width: 880px;
    margin: 0 auto;
    padding: clamp(28px, 5vw, 58px) 20px;
    display: flex;
    gap: clamp(12px, 3vw, 22px);
    align-items: flex-start;
  }
  .mark {
    flex: 0 0 auto;
    display: grid;
    place-items: center;
    width: 47px;
    height: 47px;
    border: 1px solid #6184a6;
    border-radius: 12px;
    color: #d9ebff;
    background: #244563;
  }
  .kicker { margin: 0 0 6px; color: #c7dced; font-size: 0.9rem; }
  h1 { margin: 0; overflow-wrap: anywhere; font-size: clamp(1.65rem, 5vw, 2.65rem); font-weight: 720; line-height: 1.25; }
  .debtor { margin: 12px 0 0; color: #dbeafa; overflow-wrap: anywhere; }
  .content { max-width: 880px; margin: 0 auto; padding: clamp(16px, 4vw, 30px) 20px 0; }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 18px;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .filter-pill {
    padding: 6px 12px;
    border: 1px solid #cbd7e6;
    border-radius: 999px;
    background: var(--surface-2);
    color: #274b6e;
    font-size: 0.86rem;
    font-weight: 550;
    cursor: pointer;
  }
  .filter-pill[aria-pressed="true"] {
    background: #142e49;
    border-color: #142e49;
    color: #fff;
  }
  .filter-pill[data-category="resolution"][aria-pressed="true"] {
    background: #165e3f;
    border-color: #165e3f;
  }
  .print-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 14px;
    border: 1px solid #274b6e;
    border-radius: 8px;
    background: var(--surface-2);
    color: #142e49;
    font-size: 0.88rem;
    font-weight: 600;
    cursor: pointer;
  }
  .print-btn:hover { background: #f3f7fc; }
  .list { display: grid; gap: 18px; }
  .empty {
    min-height: 175px;
    display: flex;
    flex-direction: column;
    color: #36536e;
    gap: 12px;
    align-items: center;
    justify-content: center;
    border: 1px solid #dce4ee;
    border-radius: 16px;
    background: var(--surface-2);
    padding: 20px;
    text-align: center;
  }
  .retry-btn { color: #185889; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }

  @media print {
    .public-announcements {
      min-height: auto;
      background: var(--surface-2);
      color: #000;
      padding-bottom: 0;
    }
    .hero {
      background: var(--surface-2);
      color: #000;
      border-bottom: 2px solid #142e49;
    }
    .hero-inner { padding: 0 0 12px; }
    .mark { display: none; }
    .kicker, .debtor { color: var(--text-2); }
    .content { padding: 14px 0 0; max-width: none; }
    .list { display: block; }
    .list > :global(.announcement + .announcement) { margin-block-start: 18px; }
    .no-print { display: none !important; }
  }
</style>
