<script lang="ts">
  import { meetingZh, type MeetingMessages } from "../lib/i18n/meeting.zh";
  import { CalendarDays, Pin } from "@lucide/svelte";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import {
    type PublishedCreditorAnnouncement,
  } from "@surreal-ck/shared/creditor-announcements";
  import { renderAnnouncementMarkdown } from "../lib/announcement-markdown";

  let { announcement, copy = meetingZh.announcements }: {
    copy?: MeetingMessages["announcements"];
    announcement: Omit<PublishedCreditorAnnouncement, "published_at"> & { published_at: string | null };
  } = $props();
  const body = $derived(renderAnnouncementMarkdown(announcement.body_markdown));
</script>

<article class="announcement" class:pinned={announcement.pinned} data-category={announcement.category}>
  <header>
    <div class="labels">
      {#if announcement.pinned}<span class="pin"><Pin size={13} aria-hidden="true" /> {copy.pin}</span>{/if}
      <span class="category" data-category={announcement.category}>{copy.categories[announcement.category]}</span>
      <span>{copy.version(announcement.version)}</span>
    </div>
    <h2>{announcement.title || copy.untitled}</h2>
    {#if announcement.published_at}
      <p class="published">
        <CalendarDays size={15} aria-hidden="true" />
        <time datetime={announcement.published_at}>{formatBeijingTime(announcement.published_at)}</time>
        <span>{copy.beijingTime}</span>
      </p>
    {/if}
  </header>
  <dl>
    <div><dt>{copy.caseShort}</dt><dd>{announcement.case_name || "—"}</dd></div>
    <div><dt>{copy.debtor}</dt><dd>{announcement.debtor_name || "—"}</dd></div>
    {#if announcement.filing_deadline}
      <div><dt>{copy.deadline}</dt><dd><time datetime={announcement.filing_deadline}>{announcement.filing_deadline}</time></dd></div>
    {/if}
    {#if announcement.contact_info}
      <div><dt>{copy.contact}</dt><dd>{announcement.contact_info}</dd></div>
    {/if}
    {#if announcement.meeting_preview}
      <div class="meeting"><dt>{copy.meeting}</dt><dd>{announcement.meeting_preview}</dd></div>
    {/if}
  </dl>
  <div class="body">{@html body}</div>
</article>

<style>
  .announcement {
    min-width: 0;
    overflow-wrap: anywhere;
    border: 1px solid var(--notice-border, #dce4ee);
    border-radius: 16px;
    background: var(--notice-surface, #fff);
    padding: clamp(17px, 3.5vw, 33px);
    color: var(--notice-ink, #172a40);
  }
  .pinned { border-top: 3px solid #235c91; }
  .labels, .published, .pin { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  .labels { font-size: 0.82rem; color: var(--notice-muted, #475e76); }
  .category, .pin { border-radius: 5px; padding: 3px 8px; font-weight: 650; }
  .category { background: #edf2f8; color: #274b6e; }
  .category[data-category="resolution"] { background: #e3f5ec; color: #165e3f; border: 1px solid #b5dfc9; }
  .announcement[data-category="resolution"] { border-left: 4px solid #1e7a52; }
  .pin { background: #dcebf9; color: #144775; gap: 4px; }
  h2 { margin: 10px 0 0; font-size: clamp(1.25rem, 3.2vw, 1.9rem); line-height: 1.4; font-weight: 700; }
  .published { margin: 8px 0 0; color: var(--notice-muted, #475e76); font-size: 0.85rem; column-gap: 0.55rem; row-gap: 0.25rem; }
  .published time { white-space: nowrap; font-variant-numeric: tabular-nums; }
  dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
    gap: 12px 20px;
    margin: 20px 0;
    padding: 15px 18px;
    background: var(--notice-subtle, #f3f7fc);
    border-radius: 10px;
  }
  dt { color: var(--notice-muted, #475e76); font-size: 0.8rem; }
  dd { margin: 4px 0 0; font-weight: 550; white-space: pre-wrap; }
  .meeting { grid-column: 1 / -1; }
  .body { font-size: 0.98rem; line-height: 1.8; overflow-x: auto; }
  .body :global(h1), .body :global(h2), .body :global(h3), .body :global(h4), .body :global(h5), .body :global(h6) {
    margin: 1.1em 0 0.35em;
    font-weight: 700;
    font-size: 1.12em;
  }
  .body :global(p), .body :global(ul), .body :global(ol), .body :global(blockquote), .body :global(pre), .body :global(table) {
    margin: 0 0 0.75em;
  }
  .body :global(ul), .body :global(ol) { padding-left: 1.5em; }
  .body :global(ul) { list-style: disc; }
  .body :global(ol) { list-style: decimal; }
  .body :global(blockquote) { padding-left: 0.8em; border-left: 3px solid var(--notice-border, #dce4ee); }
  .body :global(a) { color: #235c91; text-decoration: underline; }
  .body :global(pre) { white-space: pre-wrap; }
  .body :global(th), .body :global(td) { padding: 0.25em 0.5em; border: 1px solid var(--notice-border, #dce4ee); }
  .body :global(:last-child) { margin-bottom: 0; }
  @media print {
    .announcement {
      border: 1px solid var(--border-dark);
      border-radius: 6px;
      padding: 16px;
      background: var(--surface-2);
      color: #000;
    }
    header, dl, .body :global(tr) { break-inside: avoid; }
    dl { background: var(--surface); }
    .body { overflow: visible; }
    .body :global(a) { color: #000; text-decoration: underline; }
    .body :global(a)::after { content: " (" attr(href) ")"; font-size: 0.85em; color: var(--text-2); }
  }
</style>
