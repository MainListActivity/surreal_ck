<script lang="ts">
  import PublicTurnstile from "../../components/PublicTurnstile.svelte";
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
  import { onMount, untrack } from "svelte";
  import RosterMeetingPolls from "./RosterMeetingPolls.svelte";
  import { Room, RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication } from "livekit-client";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import {
    checkMeetingSupport,
    IN_APP_LABELS,
    OPEN_IN_SYSTEM_BROWSER,
    readMeetingSupportEnv,
  } from "../../lib/meeting/browser-support";
  import {
    clearRosterInvitation, createPublicRosterApi, restoreRosterInvitation, rosterCheckLabel,
    rosterErrorText, rosterExitMessage, rosterVerifyMessage, RosterRequestError, saveRosterInvitation,
    type parseRosterInvitation, type RosterSession, type RosterStatement, type RosterStatementKind,
  } from "../../lib/meeting/roster";
  import { isPollClosed, type RosterBallot, type RosterPoll } from "../../lib/meeting/roster-polls";
  import { connectRosterStream, rosterCookieOnStream, rosterStreamUrl, type RosterStream } from "../../lib/meeting/roster-stream";
  import { selectedMeetingSubscriptions } from "../../lib/meeting/sfu";

  let initialProps: ReturnType<typeof parseRosterInvitation> = $props();
  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  const challengeRequired = import.meta.env.PROD || !!import.meta.env.VITE_TURNSTILE_SITEKEY?.trim();
  const initialInvitation = untrack(() => ({
    pass: initialProps.pass,
    checkLabel: initialProps.checkLabel,
    checkMode: initialProps.checkMode,
  }));
  const restoredInvitation = restoreRosterInvitation(safeSessionStorage(), initialInvitation);
  const { pass, checkLabel, checkMode, meetingId: initialMeetingId, slot } = restoredInvitation;
  const api = createPublicRosterApi(undefined, initialMeetingId, initialMeetingId ? slot : undefined);
  const supportEnv = readMeetingSupportEnv();
  const support = checkMeetingSupport(supportEnv);
  const browserBlocked = support.kind === "in-app" || (!supportEnv.isSecureContext || !supportEnv.hasPeerConnection);
  const mobile = window.matchMedia("(pointer: coarse)").matches;
  let session = $state<RosterSession>();
  const attendeeLabel = $derived([session?.name, session?.identityHint].filter(Boolean).join(" · "));
  let restoring = $state(!!initialMeetingId);
  let polls = $state<RosterPoll[]>();
  let statements = $state<RosterStatement[]>([]);
  let statementKind = $state<RosterStatementKind>("question");
  let statementContent = $state("");
  let statementAttemptId = "";
  let statementBusy = $state(false);
  let statementError = $state("");
  let statementNotice = $state("");
  let loadedStatementsFor = "";
  let code = $state("");
  let check = $state("");
  let error = $state("");
  let syncError = $state("");
  let exit = $state("");
  let busy = $state(false);
  let connected = $state(false);
  let mediaDisconnected = $state(false);
  let consent = $state(false);
  const needsConsent = $derived(!!(session?.recording && !consent && !session.ended));
  let audioOnly = $state(false);
  let needsAudio = $state(false);
  let canSpeak = $state(false);
  let raised = $state(false);
  let mic = $state(false);
  let micBusy = $state(false);
  let tracks = $state<RemoteTrack[]>([]);
  let room: Room | undefined;
  let stopped = false;
  let poller: AdaptivePoller | undefined;
  let stream: RosterStream | undefined;
  let ballotRevision = 0;
  let allowJoin = $state(true);
  let mediaTimer: ReturnType<typeof setTimeout> | undefined;
  let syncingMedia = false;
  let leaseUntil = 0;

  function safeSessionStorage(): Storage | undefined {
    try {
      return window.sessionStorage;
    } catch {
      return undefined;
    }
  }

  function reconcile(current: Room) {
    if (room !== current) return;
    const publications: RemoteTrackPublication[] = [];
    const candidates = [];
    for (const person of current.remoteParticipants.values()) {
      for (const publication of person.trackPublications.values()) {
        if (publication.isMuted) {
          if (publication.isDesired) publication.setSubscribed(false);
          continue;
        }
        publications.push(publication);
        candidates.push({ id: publication.trackSid, identity: person.identity, source: publication.source,
          host: person.metadata === "host", cohost: person.metadata === "cohost" });
      }
    }
    const wanted = selectedMeetingSubscriptions(candidates, current.activeSpeakers.map((speaker) => speaker.identity),
      audioOnly ? "audio" : mobile ? "mobile" : "desktop", session?.focus ?? "auto");
    for (const publication of publications) {
      const subscribe = wanted.has(publication.trackSid);
      if (publication.isDesired !== subscribe) publication.setSubscribed(subscribe);
    }
    tracks = publications.flatMap((publication) => wanted.has(publication.trackSid) && publication.track ? [publication.track] : []);
  }

  function attach(element: HTMLMediaElement, track: RemoteTrack) {
    track.attach(element);
    return { destroy: () => track.detach(element) };
  }

  function detach() {
    clearTimeout(mediaTimer);
    const current = room;
    room = undefined;
    tracks = [];
    connected = false;
    needsAudio = false;
    canSpeak = raised = mic = false;
    void current?.disconnect(true).catch(() => undefined);
  }

  function handleMediaDisconnect() {
    allowJoin = false;
    detach();
    mediaDisconnected = true;
    error = "";
  }

  async function loadMyStatements(meetingId: string) {
    if (loadedStatementsFor === meetingId || stopped) return;
    loadedStatementsFor = meetingId;
    try {
      const list = await api.statements();
      if (!stopped && session?.meetingId === meetingId) {
        const ids = new Set(list.map(({ id }) => id));
        statements = [...list, ...statements.filter(({ id }) => !ids.has(id))];
      }
    } catch {
      loadedStatementsFor = "";
    }
  }

  function applySession(next: RosterSession): boolean {
    if (session && next.meetingId !== session.meetingId) return false;
    if (!session) saveRosterInvitation(safeSessionStorage(), restoredInvitation, next.meetingId);
    const focusChanged = session?.focus !== next.focus;
    session = next;
    const message = next.ended ? "主持人已结束会议" : rosterExitMessage(next.state);
    if (message) {
      exit = message;
      error = "";
      allowJoin = false;
      detach();
      poller?.stop();
      stream?.stop();
      if (!next.ended) {
        clearRosterInvitation(safeSessionStorage(), next.meetingId);
      }
    } else if (focusChanged && room) reconcile(room);
    if (next.ended ? next.canReadReceipt : next.state === "admitted" && !exit) {
      void loadMyStatements(next.meetingId);
    }
    return true;
  }

  async function submitWrittenStatement(event: SubmitEvent) {
    event.preventDefault();
    const content = statementContent.trim();
    if (!content || statementBusy || !session || session.ended || session.state !== "admitted") return;
    statementBusy = true;
    statementError = "";
    statementNotice = "";
    if (!statementAttemptId) statementAttemptId = crypto.randomUUID();
    try {
      const { statement } = await api.submitStatement({
        kind: statementKind,
        content,
        requestId: statementAttemptId,
      });
      if (!stopped) {
        if (!statements.some((item) => item.id === statement.id)) {
          statements = [...statements, statement];
        }
        statementContent = "";
        statementAttemptId = "";
        statementNotice = statement.kind === "question"
          ? "已发出书面提问，主持人可实时查看。"
          : "已提交书面发言，主持人可实时查看。";
      }
    } catch (cause) {
      if (!stopped) {
        statementError = rosterErrorText(cause, "提交失败，请稍后重试。");
      }
    } finally {
      statementBusy = false;
    }
  }

  async function stopMicrophone(current: Room) {
    const local = current.localParticipant;
    const track = local.getTrackPublication(Track.Source.Microphone)?.track;
    if (track) {
      track.stop();
      await local.unpublishTrack(track);
    }
  }

  function syncPermission(current: Room) {
    if (room !== current) return;
    const allowed = current.localParticipant.permissions?.canPublish === true;
    if (canSpeak === allowed) return;
    canSpeak = allowed;
    raised = false;
    if (!allowed) {
      mic = false;
      void stopMicrophone(current).catch(() => undefined);
    }
  }

  async function toggleMic() {
    const current = room;
    if (!current || !canSpeak || micBusy) return;
    micBusy = true;
    error = "";
    try {
      if (mic) await stopMicrophone(current);
      else await current.localParticipant.setMicrophoneEnabled(true);
      if (room !== current || !canSpeak) await stopMicrophone(current);
      else mic = current.localParticipant.isMicrophoneEnabled;
    } catch {
      if (room === current && canSpeak) error = "无法开启麦克风，请检查浏览器权限。";
    } finally {
      micBusy = false;
    }
  }

  async function raiseHand() {
    const current = room;
    raised = true;
    error = "";
    try { await api.raiseHand(); }
    catch (cause) {
      if (room !== current) return;
      raised = false;
      error = rosterErrorText(cause, "举手失败，请重试。");
    }
  }

  function updateLease(deadline: number) {
    leaseUntil = deadline;
    scheduleMedia(Math.max(1_000, Math.min(30_000, deadline - Date.now() - 25_000)));
  }

  function scheduleMedia(delay: number) {
    clearTimeout(mediaTimer);
    mediaTimer = setTimeout(() => { void syncMedia(); }, delay);
  }

  function mediaCredentials() {
    return stream?.online ? stream.renewMedia(consent) : api.credentials(consent);
  }

  async function join() {
    const grant = await mediaCredentials();
    if (stopped || exit || !allowJoin) return;
    if (grant.role !== "listener") throw new Error("名册会议仅允许接收媒体");
    const current = new Room({ adaptiveStream: true, dynacast: true, reconnectPolicy: { nextRetryDelayInMs: () => null } });
    room = current;
    for (const event of [RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected, RoomEvent.ActiveSpeakersChanged, RoomEvent.Reconnected] as const) {
      current.on(event, () => reconcile(current));
    }
    current.on(RoomEvent.AudioPlaybackStatusChanged, () => { needsAudio = !current.canPlaybackAudio; });
    current.on(RoomEvent.ParticipantPermissionsChanged, (_before, participant) => {
      if (participant === current.localParticipant) syncPermission(current);
    });
    current.on(RoomEvent.Disconnected, () => {
      if (room !== current) return;
      handleMediaDisconnect();
      requestRefresh();
    });
    try {
      await current.connect(grant.url, grant.token, { autoSubscribe: false, maxRetries: 0 });
    } catch (cause) {
      if (room === current) detach();
      throw cause;
    }
    if (room !== current) return;
    allowJoin = false;
    connected = true;
    updateLease(grant.leaseExpiresAt);
    mediaDisconnected = false;
    error = "";
    needsAudio = !current.canPlaybackAudio;
    syncPermission(current);
    reconcile(current);
  }

  function applyBallot(id: string, ballot: RosterBallot) {
    ballotRevision++;
    polls = polls?.map((poll) => poll.id === id && (!poll.ballot || Date.parse(poll.ballot.at) <= Date.parse(ballot.at))
      ? { ...poll, ballot } : poll);
  }

  async function syncMedia() {
    if (stopped || exit || session?.state !== "admitted" || needsConsent || syncingMedia) return;
    const current = room;
    if (!current && !allowJoin) return;
    if (current && Date.now() >= leaseUntil) { handleMediaDisconnect(); return; }
    syncingMedia = true;
    try {
      if (!current) await join();
      else {
        const grant = await mediaCredentials();
        if (room === current) updateLease(grant.leaseExpiresAt);
      }
    } catch (cause) {
      if (stopped || exit) return;
      if (current) {
        if (room !== current) return;
        if (isTerminalPollingError(cause) || Date.now() >= leaseUntil) handleMediaDisconnect();
        else scheduleMedia(Math.min(10_000, leaseUntil - Date.now()));
      } else if (allowJoin) {
        if (isTerminalPollingError(cause)) handleMediaDisconnect();
        else {
          error = rosterErrorText(cause, "暂无法加入会议，正在等待媒体服务。");
          if (stream?.online && !(cause instanceof RosterRequestError && (cause.status === 409 || cause.status === 423))) {
            scheduleMedia(6_000);
          }
        }
      }
    } finally {
      syncingMedia = false;
    }
  }

  function sessionDenied() {
    if (!session) return;
    syncError = "";
    polls = [];
    applySession({ ...session, state: "revoked" });
  }

  function startStream(meetingId: string) {
    stream = connectRosterStream<{ type: "snapshot"; session: RosterSession; polls: RosterPoll[] }>({
      async url(signal) {
        const url = rosterStreamUrl("/api/meeting/roster/stream", { meetingId, slot });
        if (!rosterCookieOnStream(url)) {
          const { streamToken } = await api.streamToken(signal);
          url.searchParams.set("token", streamToken);
        }
        return url;
      },
      onOnline: () => poller?.stop(),
      onFallback: () => poller?.restart(),
      onDenied: sessionDenied,
      onSnapshot(frame) {
        if (frame.session?.meetingId !== meetingId || !Array.isArray(frame.polls) || !applySession(frame.session)) return;
        polls = frame.polls;
        syncError = "";
        if (!room) void syncMedia();
        return !!exit;
      },
    });
  }

  function requestRefresh() {
    if (stopped || exit || !session) return;
    if (stream?.online) stream.refresh();
    else poller?.nudge();
  }

  async function poll(signal: AbortSignal) {
    if (stopped || signal.aborted || busy || exit || stream?.online || (pass && !session && !initialMeetingId)) return;
    const requestedBallotRevision = ballotRevision;
    try {
      const { polls: nextPolls, ...next } = await api.session({ includePolls: true, signal });
      if (stopped || signal.aborted || busy) return;
      if (!applySession(next)) return;
      syncError = "";
      if (exit || requestedBallotRevision === ballotRevision) polls = nextPolls ?? [];
      if (!exit) {
        if (!stream) startStream(next.meetingId);
        else if (!room) void syncMedia();
      }
    } catch (cause) {
      if (stopped || signal.aborted || busy) return;
      if (isTerminalPollingError(cause)) sessionDenied();
      else syncError = "暂时无法同步会议状态，请稍后重试。";
      throw cause;
    } finally {
      if (!stopped && !signal.aborted) restoring = false;
    }
  }

  function pollInterval() {
    if (!session || exit || session.ended || stream?.online) return null;
    if (session.state === "waiting") return 4_000;
    if (allowJoin && !room && !needsConsent) return 3_000;
    const now = Date.now();
    return polls?.some(({ deadline }) => !isPollClosed(deadline, now)) ? 6_000 : 12_000;
  }

  async function verify(event: SubmitEvent) {
    event.preventDefault();
    const token = turnstileToken;
    if (!pass || restoring || busy || session || stopped || (challengeRequired && !token)) return;
    busy = true;
    turnstileToken = "";
    error = "";
    try {
      const next = await api.verify(pass, code, check.trim() || undefined, token || undefined);
      if (!stopped) {
        code = check = "";
        applySession(next);
        startStream(next.meetingId);
      }
    } catch (cause) {
      if (!stopped) error = rosterVerifyMessage(cause);
    } finally {
      if (!session && !stopped) resetTurnstile();
      busy = false;
    }
  }

  onMount(() => {
    if (browserBlocked) return;
    poller = createAdaptivePoller({ refresh: poll, getIntervalMs: pollInterval });
    if (!pass || initialMeetingId) poller.nudge();
    return () => {
      stopped = true;
      stream?.stop();
      detach();
      poller?.destroy();
    };
  });
</script>

<svelte:head>
  <title>{session?.title ?? "名册会议"}{attendeeLabel ? ` · ${attendeeLabel}` : ""}</title>
</svelte:head>

<main>
  <header>
    <h1>{session?.title ?? "名册会议"}</h1>
    {#if attendeeLabel}<p>{attendeeLabel}</p>{/if}
  </header>
  {#if support.kind === "in-app"}
    <p role="alert">{IN_APP_LABELS[support.app]}内置浏览器不支持会议音视频。{OPEN_IN_SYSTEM_BROWSER}</p>
  {:else if browserBlocked && support.kind === "unsupported"}
    <p role="alert">{support.reason}。请使用最新版 Chrome、Edge 或 Safari。</p>
  {:else if exit && !(session?.ended && session?.canReadReceipt)}
    <p role="alert">{exit}</p>
  {:else if session}
    {#if exit}<p role="status">{exit}</p>{/if}
    {#if session.recording && connected}
      <p class="recording" role="status">● 存证录制中</p>
    {/if}
    {#if needsConsent}
      <p>本会议将录制音视频，并保留身份核验、入场、发言和表决记录，用于会议存证。</p>
      <label class="recording-consent"><input type="checkbox" bind:checked={consent} onchange={() => void syncMedia()} /> 我已知情并确认进入录制会议</label>
    {/if}
    {#if session.state === "waiting"}
      <p role="status">您已通过身份核验。本场为「需主持人核准准入」模式，请保持此页面打开，等待主持人准入后即可参与表决与发言。</p>
    {:else if !session.ended}
      {#if connected}
        <p role="status">已连接 · {canSpeak ? "主持人已允许发言" : raised ? "已举手，等待主持人" : "只听"}</p>
        <div class="media">
          {#each tracks as track (track)}
            {#if track.kind === Track.Kind.Video}
              <video use:attach={track} autoplay playsinline aria-label="大会视频"></video>
            {:else}
              <audio use:attach={track} autoplay></audio>
            {/if}
          {/each}
        </div>
        <div class="controls">
          {#if canSpeak}
            <button disabled={micBusy} aria-pressed={mic} onclick={() => void toggleMic()}>{mic ? "关闭麦克风" : "打开麦克风"}</button>
          {:else}
            <button disabled={raised} onclick={() => void raiseHand()}>举手申请发言</button>
          {/if}
          {#if needsAudio}<button onclick={() => void room?.startAudio().catch(() => undefined)}>开启声音</button>{/if}
          <button aria-pressed={audioOnly} onclick={() => { audioOnly = !audioOnly; if (room) reconcile(room); }}>
            {audioOnly ? "恢复视频接收" : "纯音频省流模式"}
          </button>
          <button onclick={() => { allowJoin = false; detach(); }}>离开</button>
        </div>
      {:else if !needsConsent}
        {#if allowJoin}
          <p role="status">已获准入，正在连接私有媒体…</p>
        {:else}
          {#if mediaDisconnected}
            <p role="alert">音视频已断开，表决与书面发言/提问通道仍可正常使用；如需举手发言请先点击重新连接</p>
          {/if}
          <button onclick={() => { error = ""; allowJoin = true; void syncMedia(); }}>重新连接</button>
        {/if}
      {/if}
    {/if}
  {:else if restoring}
    <p role="status">正在恢复参会会话…</p>
  {:else if pass}
    <form onsubmit={verify}>
      <label>访问码 <input required inputmode="numeric" pattern={"[0-9]{6,32}"} autocomplete="off" bind:value={code} /></label>
      <label>{rosterCheckLabel(checkLabel, checkMode)} <input type="password" required={!!checkMode} maxlength="512" autocomplete="off" bind:value={check} /></label>
      <p class="hint">
        {#if checkMode === "suffix4"}
          校对说明：请输入登记{checkLabel || "证件号码"}的后 4 位字符（不区分大小写）。
        {:else if checkMode === "full"}
          校对说明：请输入登记{checkLabel || "校对信息"}的完整内容。
        {:else}
          校对说明：如主持人未要求额外校对，此项可留空，仅凭 6 位访问码即可核验。
        {/if}
      </p>
      <PublicTurnstile action={PUBLIC_ACTION.roster} bind:token={turnstileToken} bind:reset={resetTurnstile} />
      <button disabled={busy || (challengeRequired && !turnstileToken)}>核验并参会</button>
    </form>
  {:else}
    <p role="alert">当前地址缺少参会凭证，请重新打开主持人发送的专属参会链接。</p>
  {/if}
  {#if session && (session.ended ? session.canReadReceipt : session.state === "admitted" && !exit && !needsConsent)}
    {#key session.meetingId}
      <RosterMeetingPolls {api} {polls} attendeeName={session.name} ended={!!session.ended} onrefresh={requestRefresh} onvote={applyBallot} />
      {#if !session.ended || statements.length}
        <section class="statement-box" aria-label="书面发言与现场提问">
          <h2>书面发言 / 现场提问</h2>
          {#if !session.ended}
            <p class="hint">音视频断开时也可提交书面发言或现场提问，主持人可实时查看。</p>
            <form onsubmit={submitWrittenStatement}>
              <label>提交类型
                <select bind:value={statementKind} disabled={statementBusy} onchange={() => { statementAttemptId = ""; }}>
                  <option value="question">现场提问</option>
                  <option value="statement">书面发言</option>
                </select>
              </label>
              <label>内容（最多 2000 字）
                <textarea
                  required
                  rows={3}
                  maxlength="2000"
                  bind:value={statementContent}
                  disabled={statementBusy}
                  oninput={() => { statementAttemptId = ""; }}
                  placeholder="请输入您的书面发言或提问内容…"
                ></textarea>
              </label>
              <button disabled={statementBusy || !statementContent.trim()}>提交发言 / 提问</button>
            </form>
            {#if statementError}<p role="alert">{statementError}</p>{/if}
            {#if statementNotice}<p role="status">{statementNotice}</p>{/if}
          {/if}
          {#if statements.length}
            <h3>已提交记录</h3>
            <ul>
              {#each statements as item (item.id)}
                <li>
                  <div class="statement-meta">
                    <span class="kind-tag">{item.kind === "question" ? "现场提问" : "书面发言"}</span>
                    <time datetime={item.created_at}>{formatBeijingTime(item.created_at)}</time>
                  </div>
                  <p>{item.content}</p>
                </li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}
    {/key}
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if syncError}<p role="alert">{syncError}</p>{/if}
</main>

<style>
  main { width: min(52rem, 100%); margin: 2rem auto; padding: 1.25rem; display: grid; gap: 1rem; }
  form, label { display: grid; gap: 0.5rem; }
  .recording-consent { display: flex; align-items: center; justify-content: flex-start; }
  .recording-consent input { margin: 0; flex: none; }
  form { max-width: 26rem; }
  input, button, select, textarea { padding: 0.55rem 0.7rem; border: 1px solid var(--border, #aaa); border-radius: 0.4rem; }
  button { justify-self: start; }
  .controls { display: flex; flex-wrap: wrap; gap: 0.75rem; }
  video { width: 100%; max-height: 65vh; background: #141414; }
  .recording { position: sticky; top: 0; z-index: 1; margin: 0; padding: 0.5rem; background: #a40018; color: white; }
  .hint { margin: 0; font-size: 0.85rem; color: #52606d; }
  .statement-box { display: grid; gap: 0.75rem; padding: 0.85rem; border: 1px solid var(--border, #aaa); border-radius: 0.5rem; }
  .statement-box ul { display: grid; gap: 0.5rem; margin: 0; padding: 0; list-style: none; }
  .statement-box li { display: grid; gap: 0.25rem; padding: 0.55rem; border: 1px solid var(--border, #dce4ee); border-radius: 0.4rem; }
  .statement-box li p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .statement-meta { display: flex; align-items: center; gap: 0.5rem; font-size: 0.82rem; color: #52606d; }
  .kind-tag { padding: 0.1rem 0.45rem; border-radius: 0.3rem; background: #edf2f8; color: #274b6e; font-weight: 550; }
  [role="alert"] { color: var(--danger, #b22); }
  @media (pointer: coarse) { main { margin-block: 0; } button { min-height: 44px; } }
</style>
