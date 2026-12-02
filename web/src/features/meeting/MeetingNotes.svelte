<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { getSurreal } from "../../lib/surreal";
  import { downloadFile } from "../../lib/download-file";
  import {
    listMeetingNotes, loadMeetingNote, meetingNoteMarkdown, requestMinutes, updateMeetingNote,
    type MeetingNoteDetail, type MeetingNoteSummary, type MeetingUtterance, type MinutesStatus,
    dueLabel, MEETING_TIME_ZONE,
  } from "../../lib/meeting/meeting-notes";

  const STATUS: Record<MinutesStatus, string> = { none: "未生成纪要", generating: "纪要生成中", ready: "已有纪要", failed: "纪要生成失败" };

  let notes = $state<MeetingNoteSummary[]>([]);
  let loading = $state(true);
  let error = $state("");
  let selected = $state("");
  let detail = $state<MeetingNoteDetail>();
  let utterances = $state<MeetingUtterance[]>([]);
  let busy = $state(false);
  let editing = $state(false);
  let draftTitle = $state("");
  let draftContext = $state("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function when(date: Date): string {
    return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: MEETING_TIME_ZONE });
  }
  function clock(date: Date): string {
    return date.toLocaleTimeString("zh-CN", { hour12: false, timeZone: MEETING_TIME_ZONE });
  }
  function duration(note: MeetingNoteSummary): string {
    if (!note.endedAt) return "未结束";
    return `${Math.max(1, Math.round((note.endedAt.getTime() - note.startedAt.getTime()) / 60_000))} 分钟`;
  }

  async function refreshList() {
    try {
      notes = await listMeetingNotes(getSurreal());
      error = "";
    } catch {
      error = "无法读取会议记录，请稍后重试。";
    } finally {
      loading = false;
    }
  }

  async function open(room: string) {
    if (timer) clearTimeout(timer);
    selected = room;
    editing = false;
    const result = await loadMeetingNote(getSurreal(), room).catch(() => null);
    if (disposed || selected !== room) return;
    if (!result) {
      error = "无法读取这场会议的记录。";
      return;
    }
    detail = result.note;
    utterances = result.utterances;
    notes = notes.map((item) => item.room === room ? { ...item, minutesStatus: result.note.minutesStatus, title: result.note.title } : item);
    // 生成纪要在服务端后台进行，期间定时读回结果。
    if (result.note.minutesStatus === "generating") timer = setTimeout(() => void open(room), 4_000);
  }

  async function generate() {
    if (!detail || busy) return;
    busy = true;
    error = "";
    try {
      await requestMinutes(detail.room);
      await open(detail.room);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "会议纪要生成失败";
    } finally {
      busy = false;
    }
  }

  async function saveMeta() {
    if (!detail || busy) return;
    busy = true;
    try {
      await updateMeetingNote(getSurreal(), detail.room, { title: draftTitle.trim() || detail.title, context: draftContext });
      editing = false;
      await open(detail.room);
    } catch {
      error = "会议名称或背景保存失败，只有本场主持人可以修改。";
    } finally {
      busy = false;
    }
  }

  function download() {
    if (!detail) return;
    const date = detail.startedAt.toLocaleDateString("sv-SE", { timeZone: MEETING_TIME_ZONE });
    downloadFile(new Blob([meetingNoteMarkdown(detail, utterances)], { type: "text/markdown;charset=utf-8" }), `${detail.title}-${date}.md`);
  }

  function jump(ref: number) {
    document.getElementById(`utterance-${ref}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  onMount(() => { void refreshList(); });
  onDestroy(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
  });
</script>

{#snippet refLinks(refs: number[])}
  {#each refs as ref (ref)}
    <button type="button" class="ref" title="查看第 {ref} 条发言" onclick={() => jump(ref)}>#{ref}</button>
  {/each}
{/snippet}

<section class="card meeting-notes" aria-labelledby="meeting-notes-title" data-testid="meeting-notes">
  <header>
    <h2 id="meeting-notes-title">会议记录</h2>
    <p>开启 AI 实时转写的会议会在这里保存逐条发言，会后自动生成纪要。AI 生成内容仅供参考，请人工核对。</p>
    <button type="button" onclick={() => void refreshList()}>刷新</button>
  </header>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if loading}
    <p class="muted" role="status">正在读取会议记录…</p>
  {:else if !notes.length}
    <p class="muted">还没有会议记录。在私有大会或债权人会议中由主持人开启实时转写即可开始记录。</p>
  {:else}
    <ul class="note-list">
      {#each notes as note (note.room)}
        <li>
          <button type="button" class:active={selected === note.room} onclick={() => void open(note.room)}>
            <strong>{note.title}</strong>
            <span>{when(note.startedAt)} · {duration(note)}</span>
            <span class="status {note.minutesStatus}">{STATUS[note.minutesStatus]}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if detail && selected === detail.room}
    <article class="note-detail" aria-label="会议纪要与文字记录">
      <header>
        <div>
          <h3>{detail.title}</h3>
          <p>{when(detail.startedAt)}（北京时间） · {duration(detail)}{detail.participants.length ? ` · 参会：${detail.participants.map((person) => person.name).join("、")}` : ""}</p>
        </div>
        <div class="actions">
          <button type="button" onclick={download} disabled={!utterances.length}>下载纪要与记录</button>
          {#if detail.mine}
            <button type="button" onclick={() => { editing = !editing; draftTitle = detail?.title ?? ""; draftContext = detail?.context ?? ""; }}>
              {editing ? "取消编辑" : "编辑名称与背景"}
            </button>
            <button type="button" class="primary" disabled={busy || detail.minutesStatus === "generating" || !utterances.length} onclick={() => void generate()}>
              {detail.minutes ? "重新生成纪要" : "生成纪要"}
            </button>
          {/if}
        </div>
      </header>

      {#if editing}
        <form class="meta" onsubmit={(event) => { event.preventDefault(); void saveMeta(); }}>
          <label>会议名称 <input maxlength="200" required bind:value={draftTitle} /></label>
          <label>背景与议程（帮助 AI 理解语境，修改后可重新生成纪要）
            <textarea rows="4" maxlength="4000" bind:value={draftContext}
              placeholder="例如：会议目的、议程，会上会提到的人名、公司名、专有名词"></textarea>
          </label>
          <button class="primary" disabled={busy}>保存</button>
        </form>
      {:else if detail.context}
        <p class="context"><strong>背景与议程：</strong>{detail.context}</p>
      {/if}

      {#if detail.minutesStatus === "generating"}
        <p class="muted" role="status">AI 正在根据 {utterances.length} 条发言生成纪要，通常需要半分钟到两分钟…</p>
      {:else if detail.minutesStatus === "failed"}
        <p class="error" role="alert">纪要生成失败：{detail.minutesError ?? "未知原因"}{detail.mine ? "。可点击「生成纪要」重试。" : ""}</p>
      {/if}

      {#if detail.minutes}
        {@const minutes = detail.minutes}
        <div class="minutes">
          <p class="disclaimer">AI 根据语音转写生成，仅供参考；#数字为所依据的发言编号，点击可定位核对。</p>
          <h4>会议概述</h4>
          <p>{minutes.summary}</p>
          {#if minutes.checks?.length}
            <div class="checks" data-testid="minutes-checks">
              <h4>需人工核对（{minutes.checks.length}）</h4>
              <ul>
                {#each minutes.checks as item, index (index)}
                  <li><span class="badge">{item.kind}</span>{item.content} {@render refLinks(item.refs)}</li>
                {/each}
              </ul>
            </div>
          {/if}
          {#if minutes.topics.length}
            <h4>议题与讨论</h4>
            {#each minutes.topics as topic, index (index)}
              <h5>{topic.title} {@render refLinks(topic.refs)}</h5>
              <ul>{#each topic.points as point, pointIndex (pointIndex)}<li>{point}</li>{/each}</ul>
            {/each}
          {/if}
          {#if minutes.decisions.length}
            <h4>决定事项</h4>
            <ul>
              {#each minutes.decisions as item, index (index)}
                <li><span class="badge" class:pending={item.status === "待确认"}>{item.status}</span>{item.content}{item.decidedBy ? `（${item.decidedBy}）` : ""} {@render refLinks(item.refs)}</li>
              {/each}
            </ul>
          {/if}
          {#if minutes.requests?.length}
            <h4>各方诉求与主张</h4>
            <ul class="requests">
              {#each minutes.requests as item, index (index)}
                <li>
                  <strong>{item.party}</strong>：{item.content} {@render refLinks(item.refs)}
                  <div class="response"><span class="badge" class:pending={item.status === "未回应"}>{item.status}</span>{item.response ?? "会上未作回应"}</div>
                </li>
              {/each}
            </ul>
          {/if}
          {#if minutes.actionItems.length}
            <h4>待办事项</h4>
            <table>
              <thead><tr><th>事项</th><th>负责人</th><th>期限</th><th>依据</th></tr></thead>
              <tbody>
                {#each minutes.actionItems as item, index (index)}
                  <tr><td>{item.task}</td><td>{item.owner ?? "未明确"}</td><td>{dueLabel(item)}</td><td>{@render refLinks(item.refs)}</td></tr>
                {/each}
              </tbody>
            </table>
          {/if}
          {#if minutes.openQuestions.length}
            <h4>待议问题</h4>
            <ul>{#each minutes.openQuestions as item, index (index)}<li>{item.content} {@render refLinks(item.refs)}</li>{/each}</ul>
          {/if}
          {#if minutes.caveats.length}
            <h4>{minutes.checks?.length ? "其他提示" : "需人工核对"}</h4>
            <ul class="caveats">{#each minutes.caveats as item, index (index)}<li>{item}</li>{/each}</ul>
          {/if}
          {#if detail.minutesAt}<p class="muted">生成于 {when(detail.minutesAt)}{detail.minutesModel ? ` · ${detail.minutesModel}` : ""}</p>{/if}
        </div>
      {/if}

      <details class="transcript" open={!detail.minutes}>
        <summary>发言记录（{utterances.length} 条）</summary>
        {#if utterances.length}
          <ol>
            {#each utterances as item, index (`${item.at.getTime()}-${item.seq}`)}
              <li id="utterance-{index + 1}">
                <span class="num">#{index + 1}</span>
                <time datetime={item.at.toISOString()}>{clock(item.at)}</time>
                <strong>{item.speakerName}</strong>
                <span>{item.text}</span>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="muted">这场会议还没有保存的发言。</p>
        {/if}
      </details>
    </article>
  {/if}
</section>

<style>
  .meeting-notes { display: grid; gap: 12px; margin-top: 16px; }
  .meeting-notes > header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
  .meeting-notes > header h2 { margin: 0; font-size: 15px; }
  .meeting-notes > header p { flex: 1 1 320px; margin: 0; font-size: 13px; color: var(--text-2); }
  .muted { margin: 0; font-size: 13px; color: var(--text-3); }
  .error { margin: 0; font-size: 13px; color: var(--error); }
  .note-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; max-height: 260px; overflow-y: auto; }
  .note-list button { display: flex; width: 100%; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; padding: 8px 10px; text-align: left; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
  .note-list button.active { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 6%, var(--surface)); }
  .note-list strong { flex: 1 1 200px; font-size: 14px; }
  .note-list span { font-size: 12px; color: var(--text-3); }
  .status.ready { color: var(--success, var(--text-2)); }
  .status.generating { color: var(--primary); }
  .status.failed { color: var(--error); }
  .note-detail { display: grid; gap: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
  .note-detail > header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px; }
  .note-detail h3 { margin: 0; font-size: 16px; }
  .note-detail > header p { margin: 4px 0 0; font-size: 12px; color: var(--text-3); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .meta { display: grid; gap: 8px; }
  .meta label { display: grid; gap: 4px; font-size: 13px; }
  .meta input, .meta textarea { width: 100%; font: inherit; }
  .meta button { justify-self: start; }
  .context { margin: 0; font-size: 13px; color: var(--text-2); white-space: pre-wrap; }
  .minutes { display: grid; gap: 6px; font-size: 14px; line-height: 1.65; }
  .minutes h4 { margin: 10px 0 0; font-size: 14px; }
  .minutes h5 { margin: 6px 0 0; font-size: 13px; }
  .minutes p, .minutes ul { margin: 0; }
  .minutes ul { padding-left: 1.2rem; }
  .disclaimer { font-size: 12px; color: var(--text-3); }
  .badge { display: inline-block; margin-right: 6px; padding: 0 6px; border-radius: 4px; font-size: 12px; background: color-mix(in srgb, var(--primary) 12%, var(--surface)); color: var(--primary); }
  .badge.pending { background: color-mix(in srgb, var(--text-3) 14%, var(--surface)); color: var(--text-2); }
  .ref { padding: 0 4px; border: none; background: none; color: var(--primary); font-size: 12px; cursor: pointer; }
  .ref:hover { text-decoration: underline; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 6px 8px; border: 1px solid var(--border); text-align: left; vertical-align: top; }
  th { background: var(--surface-2); font-weight: 600; }
  .caveats li { color: var(--text-2); }
  .requests .response { margin-top: 2px; color: var(--text-2); font-size: 13px; }
  .checks { margin: 8px 0; padding: 8px 12px; border: 1px solid color-mix(in srgb, var(--warning, #b45309) 40%, var(--border)); border-radius: 6px; background: color-mix(in srgb, var(--warning, #b45309) 6%, var(--surface)); }
  .checks h4 { margin-top: 0; }
  .checks .badge { background: color-mix(in srgb, var(--warning, #b45309) 14%, var(--surface)); color: var(--warning, #b45309); }
  .transcript summary { cursor: pointer; font-weight: 600; font-size: 13px; }
  .transcript ol { display: grid; gap: 6px; margin: 8px 0 0; padding: 0; list-style: none; max-height: 420px; overflow-y: auto; }
  .transcript li { display: flex; flex-wrap: wrap; gap: 2px 8px; font-size: 13px; line-height: 1.6; scroll-margin: 40px; }
  .transcript li:target, .transcript li:focus-within { background: color-mix(in srgb, var(--primary) 8%, transparent); }
  .transcript .num { color: var(--text-3); font-variant-numeric: tabular-nums; min-width: 2.5em; }
  .transcript time { color: var(--text-3); font-variant-numeric: tabular-nums; }
</style>
