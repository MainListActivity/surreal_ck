<script lang="ts">
  import PublicTurnstile from "../../components/PublicTurnstile.svelte";
  import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
  import { onMount } from "svelte";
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
    createPublicRosterApi, rosterCheckLabel, rosterErrorText, rosterExitMessage, rosterVerifyMessage, RosterRequestError,
    type parseRosterInvitation, type RosterSession,
  } from "../../lib/meeting/roster";
  import { isPollClosed, type RosterBallot, type RosterPoll } from "../../lib/meeting/roster-polls";
  import { connectRosterStream, rosterCookieOnStream, rosterStreamUrl, type RosterStream } from "../../lib/meeting/roster-stream";
  import { selectedMeetingSubscriptions } from "../../lib/meeting/sfu";

  let { pass, checkLabel, checkMode }: ReturnType<typeof parseRosterInvitation> = $props();
  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  const challengeRequired = import.meta.env.PROD || !!import.meta.env.VITE_TURNSTILE_SITEKEY?.trim();
  const tabMeetingKey = "roster-meeting-id";
  const api = createPublicRosterApi(undefined, restoreMeetingId());
  const supportEnv = readMeetingSupportEnv();
  const support = checkMeetingSupport(supportEnv);
  const browserBlocked = support.kind === "in-app" || (!supportEnv.isSecureContext || !supportEnv.hasPeerConnection);
  const mobile = window.matchMedia("(pointer: coarse)").matches;
  let session = $state<RosterSession>();
  let polls = $state<RosterPoll[]>();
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

  function restoreMeetingId() {
    try {
      if (pass) window.sessionStorage.removeItem(tabMeetingKey);
      else return window.sessionStorage.getItem(tabMeetingKey) ?? undefined;
    } catch {
      // 禁用浏览器存储时，本页仍可绑定核验后的会话。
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

  function applySession(next: RosterSession): boolean {
    if (session && next.meetingId !== session.meetingId) return false;
    if (!session) {
      try { window.sessionStorage.setItem(tabMeetingKey, next.meetingId); }
      catch { /* 本页实例仍持有场次绑定。 */ }
    }
    const focusChanged = session?.focus !== next.focus;
    if (session?.title !== next.title) document.title = next.title;
    session = next;
    const message = next.ended ? "主持人已结束会议" : rosterExitMessage(next.state);
    if (message) {
      exit = message;
      error = "";
      allowJoin = false;
      detach();
      poller?.stop();
      stream?.stop();
    } else if (focusChanged && room) reconcile(room);
    return true;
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
        const url = rosterStreamUrl("/api/meeting/roster/stream");
        url.searchParams.set("meeting", meetingId);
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
    if (stopped || signal.aborted || busy || exit || stream?.online || (pass && !session)) return;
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
    if (!pass || busy || session || stopped || (challengeRequired && !token)) return;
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
    if (!pass) poller.nudge();
    return () => {
      stopped = true;
      stream?.stop();
      detach();
      poller?.destroy();
    };
  });
</script>

<main>
  <h1>{session?.title ?? "名册会议"}</h1>
  {#if support.kind === "in-app"}
    <p role="alert">{IN_APP_LABELS[support.app]}内置浏览器不支持会议音视频。{OPEN_IN_SYSTEM_BROWSER}</p>
  {:else if browserBlocked && support.kind === "unsupported"}
    <p role="alert">{support.reason}。请使用最新版 Chrome、Edge 或 Safari。</p>
  {:else if exit}
    <p role="alert">{exit}</p>
  {:else if session}
    <label>参会显示名 <input value={session.name} readonly /></label>
    {#if session.recording && connected}
      <p class="recording" role="status">● 存证录制中</p>
    {/if}
    {#if needsConsent}
      <p>本会议将录制音视频，并保留身份核验、入场、发言和表决记录，用于会议存证。</p>
      <label class="recording-consent"><input type="checkbox" bind:checked={consent} onchange={() => void syncMedia()} /> 我已知情并确认进入录制会议</label>
    {/if}
    {#if session.state === "waiting"}
      <p role="status">正在等候主持人准入，请保持此页面打开。</p>
    {:else if connected}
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
          <p role="alert">音视频已断开，表决仍可正常提交并下载回执；如需举手发言请先点击重新连接</p>
        {/if}
        <button onclick={() => { error = ""; allowJoin = true; void syncMedia(); }}>重新连接</button>
      {/if}
    {/if}
  {:else if pass}
    <form onsubmit={verify}>
      <label>访问码 <input required inputmode="numeric" pattern={"[0-9]{6,32}"} autocomplete="off" bind:value={code} /></label>
      <label>{rosterCheckLabel(checkLabel, checkMode)} <input type="password" required={!!checkMode} maxlength="512" autocomplete="off" bind:value={check} /></label>
      <PublicTurnstile action={PUBLIC_ACTION.roster} bind:token={turnstileToken} bind:reset={resetTurnstile} />
      <button disabled={busy || (challengeRequired && !turnstileToken)}>核验并参会</button>
    </form>
  {:else}
    <p role="alert">当前地址缺少参会凭证，请重新打开主持人发送的专属参会链接。</p>
  {/if}
  {#if session && (session.ended ? session.canReadReceipt : session.state === "admitted" && !exit && !needsConsent)}
    {#key session.meetingId}
      <RosterMeetingPolls {api} {polls} ended={!!session.ended} onrefresh={requestRefresh} onvote={applyBallot} />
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
  input, button { padding: 0.55rem 0.7rem; border: 1px solid var(--border, #aaa); border-radius: 0.4rem; }
  button { justify-self: start; }
  .controls { display: flex; flex-wrap: wrap; gap: 0.75rem; }
  video { width: 100%; max-height: 65vh; background: #141414; }
  .recording { position: sticky; top: 0; z-index: 1; margin: 0; padding: 0.5rem; background: #a40018; color: white; }
  [role="alert"] { color: var(--danger, #b22); }
  @media (pointer: coarse) { main { margin-block: 0; } button { min-height: 44px; } }
</style>
