<script lang="ts">
  import { ClipboardList, Gavel, Megaphone, Users } from "@lucide/svelte";
  import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
  import { formatClaimPortalTime } from "@surreal-ck/shared/claims-portal";

  let { progress, loading, error }: {
    progress: CreditorCaseProgress | null;
    loading: boolean;
    error: string;
  } = $props();
</script>

<section class="overview" aria-label="案件阶段进度概览" aria-busy={loading}>
  <h3>案件阶段进度概览</h3>
  {#if error}<p class="message" role="alert">{error}</p>{/if}
  {#if progress}
    <div class="stages">
      <section class="stage">
        <h4><Megaphone size={16} aria-hidden="true" /> 公告发布</h4>
        <dl>
          <div><dt>已发布公告</dt><dd>{progress.publishedAnnouncements} 份</dd></div>
          <div><dt>最近申报截止日期</dt><dd>{progress.latestFilingDeadline ?? "待公布"}</dd></div>
        </dl>
      </section>
      <section class="stage">
        <h4><ClipboardList size={16} aria-hidden="true" /> 申报收集</h4>
        <dl>
          <div><dt>名册债权人</dt><dd>{progress.rosterSize} 位</dd></div>
          <div><dt>外部已提交</dt><dd>{progress.externalSubmitted} 户</dd></div>
          <div><dt>待补正</dt><dd>{progress.needsInfo} 笔</dd></div>
        </dl>
      </section>
      <section class="stage">
        <h4><Gavel size={16} aria-hidden="true" /> 审查发布</h4>
        <dl>
          <div><dt>结论待定</dt><dd>{progress.pendingDecision} 笔</dd></div>
          <div><dt>已公布结论</dt><dd>{progress.publishedDecisions} 笔</dd></div>
        </dl>
      </section>
      <section class="stage">
        <h4><Users size={16} aria-hidden="true" /> 正式会议</h4>
        <dl>
          <div><dt>名册会议</dt><dd>{progress.rosterMeetingCount} 场</dd></div>
        </dl>
        {#if progress.latestOpenMeeting}
          <div class="meeting">
            <p class="message">最近开放会议</p>
            <strong>{progress.latestOpenMeeting.title}</strong>
            <time datetime={progress.latestOpenMeeting.scheduledAt}>{formatClaimPortalTime(progress.latestOpenMeeting.scheduledAt)}（北京时间）</time>
          </div>
        {:else}
          <p class="message">暂无开放会议</p>
        {/if}
      </section>
    </div>
  {:else if loading}
    <p class="message" role="status">正在加载案件进度…</p>
  {/if}
</section>

<style>
  .overview { display: grid; gap: 10px; }
  h3 { font-size: 0.95rem; font-weight: 680; }
  .stages {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 9px;
  }
  .stage { min-width: 0; background: var(--muted); border-radius: 10px; padding: 10px 12px; }
  h4 { display: flex; align-items: center; gap: 6px; margin: 0 0 8px; font-size: 0.88rem; font-weight: 650; }
  h4 :global(svg) { color: #31638f; flex: none; }
  dl { display: grid; gap: 4px; }
  dl div { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 2px 7px; }
  dt, .message, time { color: var(--muted-foreground); font-size: 0.8rem; }
  dd { font-size: 0.83rem; font-weight: 650; font-variant-numeric: tabular-nums; }
  .meeting { overflow-wrap: anywhere; margin-top: 5px; }
  .meeting strong, time { display: block; }
  .meeting strong { font-size: 0.82rem; }
  .stage .message { margin-top: 5px; }
  @media (max-width: 700px) { .stages { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
