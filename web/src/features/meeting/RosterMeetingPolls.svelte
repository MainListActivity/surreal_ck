<script lang="ts">
  import { onMount } from "svelte";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import type { VoterStanding } from "@surreal-ck/shared/roster-meeting-voting";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { rosterErrorText, type createPublicRosterApi } from "../../lib/meeting/roster";
  import { canCastRosterBallot, downloadMeetingFile, isPollClosed, type RosterBallot, type RosterPoll } from "../../lib/meeting/roster-polls";

  let { api, attendeeName, ended, voterStanding, polls: providedPolls, onrefresh, onvote }: {
    api: ReturnType<typeof createPublicRosterApi>; attendeeName: string; ended: boolean; polls?: RosterPoll[]; voterStanding?: VoterStanding;
    onrefresh?: () => void; onvote?: (id: string, ballot: RosterBallot) => void;
  } = $props();
  let localPolls = $state<RosterPoll[]>();
  const polls = $derived(providedPolls ?? localPolls);
  let now = $state(Date.now());
  let loadError = $state("");
  let actionError = $state("");
  let busy = $state("");
  type Attempt = { option: string; note?: string; requestId: string };
  let drafts = $state<Record<string, { option: string; note: string; attempt?: Attempt }>>({});
  let disposed = false;
  let poller: AdaptivePoller | undefined;
  let wasEnded: boolean | undefined;
  let revision = 0;

  async function refresh() {
    if (busy || disposed) return;
    const requested = revision;
    try {
      const next = await api.polls();
      if (!disposed && requested === revision) { localPolls = next; loadError = ""; }
    } catch (cause) {
      if (!disposed && requested === revision) {
        loadError = rosterErrorText(cause, "暂时无法加载表决。");
        if (isTerminalPollingError(cause)) {
          localPolls = [];
          drafts = {};
        }
      }
      throw cause;
    }
  }

  function requestRefresh() {
    if (disposed) return;
    now = Date.now();
    if (onrefresh) onrefresh();
    else poller?.nudge();
  }

  function edit(poll: RosterPoll) {
    actionError = "";
    drafts[poll.id] = { option: poll.ballot?.option ?? "", note: poll.ballot?.note ?? "" };
  }

  async function vote(event: SubmitEvent, poll: RosterPoll) {
    event.preventDefault();
    const draft = drafts[poll.id];
    if (busy || !draft?.option || !canCastRosterBallot(poll, Date.now(), ended)) return;
    busy = poll.id;
    actionError = "";
    try {
      const note = draft.note.trim() || undefined;
      const attempt = draft.attempt?.option === draft.option && draft.attempt.note === note
        ? draft.attempt : { option: draft.option, note, requestId: crypto.randomUUID() };
      draft.attempt = attempt;
      const ballot = await api.vote(poll.id, attempt);
      if (!disposed) {
        revision++;
        if (onvote) onvote(poll.id, ballot);
        else localPolls = localPolls?.map((item) => item.id === poll.id ? { ...item, ballot } : item);
        delete drafts[poll.id];
      }
    } catch (cause) {
      if (!disposed) {
        actionError = rosterErrorText(cause, "暂无法确认表决是否提交成功。请先核对页面上的提交记录或个人回执，请勿盲目重复点击提交。");
      }
    } finally {
      busy = "";
      requestRefresh();
    }
  }

  async function receipt(poll: RosterPoll) {
    if (busy || !poll.ballot) return;
    const { receiptNo } = poll.ballot;
    const attendee = Array.from(attendeeName.trim() || "参会人").slice(0, 20).join("");
    const title = Array.from(poll.title).slice(0, 32).join("");
    actionError = "";
    busy = poll.id;
    try {
      const file = await api.receipt(poll.id);
      if (!disposed) downloadMeetingFile(file, `${attendee}-${title}-${receiptNo}.pdf`);
    } catch (cause) {
      if (!disposed) actionError = rosterErrorText(cause, "下载个人回执失败，请稍后重试。");
    } finally { busy = ""; }
  }

  $effect(() => {
    if (ended && wasEnded === false) poller?.stop();
    wasEnded = ended;
    if (polls) now = Date.now();
  });

  onMount(() => {
    if (!onrefresh && providedPolls === undefined) {
      poller = createAdaptivePoller({
        refresh,
        getIntervalMs: () => ended ? null : localPolls?.some(({ deadline }) => !isPollClosed(deadline, Date.now())) ? 6_000 : 12_000,
      });
      poller.nudge();
    }
    return () => { disposed = true; poller?.destroy(); };
  });
</script>

<section class="ui-native polls" aria-label="会议表决">
  <header class="polls-head"><h2>会议表决</h2>
  {#if !ended}<button class="refresh" disabled={!!busy} onclick={requestRefresh}>刷新表决</button>{/if}</header>
  {#if !polls && !loadError}<p role="status">正在加载表决…</p>{/if}
  {#if loadError}<p role="alert">{loadError}</p>{/if}
  {#if actionError}<p role="alert">{actionError}</p>{/if}
  {#each polls ?? [] as poll (poll.id)}
    {@const draft = drafts[poll.id]}
    {@const editable = canCastRosterBallot(poll, now, ended)}
    <article>
      <h3>{poll.title}</h3>
      <p class="meta"><span class="tag" class:open={!(ended || isPollClosed(poll.deadline, now))}>{ended || isPollClosed(poll.deadline, now) ? "已截止" : "进行中"}</span> {poll.allowChange ? "截止前可改票" : "提交后不可更改"}</p>
      <p class="meta">截止时间（北京时间）<time datetime={poll.deadline}>{formatBeijingTime(poll.deadline)}</time></p>
      <details><summary>议题版本</summary><code>{poll.version}</code></details>
      {#if poll.ballot}
        <p class="recorded" role="status">表决已记入：{poll.options.find(({ key }) => key === poll.ballot?.option)?.label ?? poll.ballot.option}</p>
        <p>提交时间（北京时间）<time datetime={poll.ballot.at}>{formatBeijingTime(poll.ballot.at)}</time></p>
        <p>回执编号 <code>{poll.ballot.receiptNo}</code></p>
        {#if poll.ballot.note}<p>书面意见：{poll.ballot.note}</p>{/if}
        <button disabled={!!busy} onclick={() => void receipt(poll)}>下载个人回执 PDF</button>
      {/if}
      {#if editable}
        {#if draft}
          <form onsubmit={(event) => void vote(event, poll)}>
            <p class="standing">{voterStanding?.summaryText ?? "暂未取得本户表决权口径，请向会议管理人核对。"}</p>
            <label>选择选项
              <select required bind:value={draft.option} disabled={!!busy}>
                <option value="" disabled>请选择</option>
                {#each poll.options as option (option.key)}<option value={option.key}>{option.label}</option>{/each}
              </select>
            </label>
            <label>书面异议或意见（选填）<textarea bind:value={draft.note} disabled={!!busy}></textarea></label>
            <div class="actions">
              <button class="primary" disabled={!!busy || !draft.option}>确认提交</button>
              <button type="button" disabled={!!busy} onclick={() => { delete drafts[poll.id]; }}>取消</button>
            </div>
          </form>
        {:else}
          <button class="primary" disabled={!!busy} onclick={() => edit(poll)}>{poll.ballot ? "修改表决" : "填写表决"}</button>
        {/if}
      {/if}
    </article>
  {:else}
    {#if polls && !loadError}<p>暂无表决议题。</p>{/if}
  {/each}
</section>

<style>
  .polls { display: grid; gap: 0.75rem; }
  .polls-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem; margin-top: 0.5rem; }
  article, form, label { display: grid; gap: 0.5rem; }
  article { gap: 0.6rem; padding: 1.1rem 1.25rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); box-shadow: var(--shadow-xs); }
  article > :global(button) { justify-self: start; }
  p { margin: 0; color: var(--text-1); font-size: var(--fs-md); }
  .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; color: var(--text-3); font-size: var(--fs-sm); }
  .standing { padding: 0.6rem 0.75rem; border-left: 3px solid var(--info); background: var(--info-bg); }
  .tag { padding: 0.05rem 0.55rem; border-radius: var(--radius-pill); background: var(--soft); color: var(--text-2); font-size: var(--fs-xs); font-weight: 600; }
  .tag.open { background: var(--success-bg); color: var(--success); }
  .recorded { padding: 0.55rem 0.8rem; border-radius: var(--radius-control); background: var(--primary-light); color: var(--primary-hover); font-weight: 650; }
  details { color: var(--text-3); font-size: var(--fs-sm); }
  summary { cursor: pointer; }
  code { overflow-wrap: anywhere; font-size: var(--fs-sm); }
  form { gap: 0.85rem; padding-top: 0.75rem; border-top: 1px dashed var(--border); }
  label { color: var(--text-1); font-weight: 600; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  @media (pointer: coarse), (max-width: 640px) { .polls :global(button) { min-height: 44px; } }
</style>
