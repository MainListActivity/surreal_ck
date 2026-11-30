<script lang="ts">
  import { onMount } from "svelte";
  import { FileText, Megaphone } from "@lucide/svelte";
  import type { PublishedCreditorAnnouncement } from "@surreal-ck/shared/creditor-announcements";
  import CreditorAnnouncementArticle from "../components/CreditorAnnouncementArticle.svelte";
  import { fetchPublicAnnouncements } from "../lib/creditor-announcements-api";

  let { slug }: { slug: string } = $props();
  let notices = $state<PublishedCreditorAnnouncement[]>([]);
  let loading = $state(true);
  let error = $state("");
  const request = new AbortController();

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
        <button type="button" onclick={() => void load()}>重新加载</button>
      </div>
    {:else if notices.length === 0}
      <div class="empty">
        <FileText size={26} aria-hidden="true" />
        <p>暂无已发布的债权人公告。</p>
      </div>
    {:else}
      <section class="list" aria-label="已发布公告">
        {#each notices as announcement}
          <CreditorAnnouncementArticle {announcement} />
        {/each}
      </section>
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
    background: #fff;
    padding: 20px;
    text-align: center;
  }
  button { color: #185889; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
</style>
