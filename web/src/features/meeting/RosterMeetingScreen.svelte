<script lang="ts">
  import JijiSupportWidget from "../../components/JijiSupportWidget.svelte";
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
    type parseRosterInvitation, type RosterPassStatus, type RosterSession, type RosterStatement, type RosterStatementKind,
  } from "../../lib/meeting/roster";
  import { isPollClosed, type RosterBallot, type RosterPoll } from "../../lib/meeting/roster-polls";
  import { connectRosterStream, rosterCookieOnStream, rosterStreamUrl, type RosterStream } from "../../lib/meeting/roster-stream";
  import { selectedMeetingSubscriptions } from "../../lib/meeting/sfu";
  import { watchMicLevel } from "../../lib/meeting/mic-level";
  import { deviceErrorText } from "../../lib/meeting/local-media";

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
  let checkingPass = $state(!!pass && !initialMeetingId);
  let passStatus = $state<RosterPassStatus>();
  const invalidPass = $derived(passStatus && passStatus.status !== "open" ? passStatus.message : undefined);
  const title = $derived(session?.title ?? passStatus?.title ?? "名册会议");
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
  /** 本地麦克风音量（0–1），只用于提示声音是否送出。 */
  let level = $state(0);
  let stopLevel: (() => void) | undefined;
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
    stopLevel?.();
    stopLevel = undefined;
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

  function meterMicrophone(current: Room) {
    stopLevel?.();
    stopLevel = undefined;
    const track = current.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.mediaStreamTrack;
    if (!track) return;
    try {
      stopLevel = watchMicLevel(track, (value) => { level = value; });
    } catch {
      // 浏览器不支持音频分析时不显示音量，不影响发言。
    }
  }

  async function stopMicrophone(current: Room) {
    stopLevel?.();
    stopLevel = undefined;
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
      else {
        mic = current.localParticipant.isMicrophoneEnabled;
        if (mic) meterMicrophone(current);
      }
    } catch (failure) {
      if (room === current && canSpeak) error = deviceErrorText(failure, "麦克风");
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
        if (frame.session?.meetingId !== meetingId || !Array.isArray(frame.polls)) return;
        if (!applySession({ voterStanding: session?.voterStanding, ...frame.session })) return;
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
    if (!pass || restoring || checkingPass || invalidPass || busy || session || stopped || (challengeRequired && !token)) return;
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
      if (stopped) return;
      const message = rosterVerifyMessage(cause);
      if (cause instanceof RosterRequestError && cause.code === "meeting_closed") passStatus = { ...passStatus, status: "closed", message };
      else error = message;
    } finally {
      if (!session && !stopped) resetTurnstile();
      busy = false;
    }
  }

  onMount(() => {
    const inspection = new AbortController();
    if (!initialMeetingId && pass && !restoring) {
      void api.passStatus(pass, inspection.signal).then((status) => {
        if (!stopped) passStatus = status;
      }).catch(() => undefined).finally(() => { if (!stopped) checkingPass = false; });
    }
    if (!browserBlocked) {
      poller = createAdaptivePoller({ refresh: poll, getIntervalMs: pollInterval });
      if (!pass || initialMeetingId) poller.nudge();
    }
    return () => {
      stopped = true;
      inspection.abort();
      stopLevel?.();
      stream?.stop();
      detach();
      poller?.destroy();
    };
  });
</script>

<svelte:head>
  <title>{title}{attendeeLabel ? ` · ${attendeeLabel}` : ""}</title>
</svelte:head>

<main class="ui-native roster-page" class:narrow={!session && !!pass}>
  <header class="page-head">
    <span class="eyebrow">吉吉 · 名册会议</span>
    <h1>{title}</h1>
    {#if attendeeLabel}<p>{attendeeLabel}</p>{/if}
  </header>
  {#if !session && invalidPass}
    <p class="notice" role="alert">{invalidPass}</p>
  {:else if checkingPass}
    <p role="status">正在读取参会凭证状态…</p>
  {:else if support.kind === "in-app"}
    <p role="alert">{IN_APP_LABELS[support.app]}内置浏览器不支持会议音视频。{OPEN_IN_SYSTEM_BROWSER}</p>
  {:else if browserBlocked && support.kind === "unsupported"}
    <p role="alert">{support.reason}。请使用最新版 Chrome、Edge 或 Safari。</p>
  {:else if exit && !(session?.ended && session?.canReadReceipt)}
    <p role="alert">{exit}</p>
  {:else if session}
    {#if exit}<p role="status">{exit}</p>{/if}
    {#if session.voterStanding}<p class="notice">{session.voterStanding.summaryText}</p>{/if}
    {#if session.recording && connected}
      <p class="recording" role="status"><span class="dot" aria-hidden="true"></span>存证录制中</p>
    {/if}
    {#if session.transcribing && connected}
      <p class="transcribing" role="status">主持人已开启 AI 实时转写，发言将被转写为文字并保存为会议记录</p>
      {#if session.transcriptionPaused}
        <p class="notice" role="alert">AI 转写暂时中断，正在自动恢复；中断期间最近约 1 分钟的发言会在恢复后补转写。如发言较长，可在恢复后简要复述要点。</p>
      {/if}
    {/if}
    {#if needsConsent}
      <p class="notice">本会议将录制音视频，并保留身份核验、入场、发言和表决记录，用于会议存证。</p>
      <label class="recording-consent"><input type="checkbox" bind:checked={consent} onchange={() => void syncMedia()} /> 我已知情并确认进入录制会议</label>
    {/if}
    {#if session.state === "waiting"}
      <p class="state waiting" role="status"><span class="pulse" aria-hidden="true"></span>您已通过身份核验。本场为「需主持人核准准入」模式，请保持此页面打开，等待主持人准入后即可参与表决与发言。</p>
    {:else if !session.ended}
      {#if connected}
        <p class="state live" role="status">已连接 · {canSpeak ? "主持人已允许发言" : raised ? "已举手，等待主持人" : "只听"}</p>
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
            {#if mic}
              <span class="mic-level" role="meter" aria-label="麦克风音量" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(level * 100)}
                title={level > 0.05 ? "正在收到你的声音" : "未检测到声音，请检查麦克风"}><span style:width={`${Math.round(level * 100)}%`}></span></span>
            {/if}
          {:else}
            <button class="primary" disabled={raised} onclick={() => void raiseHand()}>举手申请发言</button>
          {/if}
          {#if needsAudio}<button onclick={() => void room?.startAudio().catch(() => undefined)}>开启声音</button>{/if}
          <button aria-pressed={audioOnly} onclick={() => { audioOnly = !audioOnly; if (room) reconcile(room); }}>
            {audioOnly ? "恢复视频接收" : "纯音频省流模式"}
          </button>
          <button class="danger leave" onclick={() => { allowJoin = false; detach(); }}>离开</button>
        </div>
      {:else if !needsConsent}
        {#if allowJoin}
          <p role="status">已获准入，正在连接私有媒体…</p>
        {:else}
          {#if mediaDisconnected}
            <p role="alert">音视频已断开，表决与书面发言/提问通道仍可正常使用；如需举手发言请先点击重新连接</p>
          {/if}
          <button class="primary" onclick={() => { error = ""; allowJoin = true; void syncMedia(); }}>重新连接</button>
        {/if}
      {/if}
    {/if}
  {:else if restoring}
    <p role="status">正在恢复参会会话…</p>
  {:else if pass}
    <form class="verify-card" onsubmit={verify}>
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
      <button class="primary" disabled={busy || (challengeRequired && !turnstileToken)}>核验并参会</button>
    </form>
  {:else}
    <p role="alert">当前地址缺少参会凭证，请重新打开主持人发送的专属参会链接。</p>
  {/if}
  {#if session && (session.ended ? session.canReadReceipt : session.state === "admitted" && !exit && !needsConsent)}
    {#key session.meetingId}
      <RosterMeetingPolls {api} {polls} attendeeName={session.name} voterStanding={session.voterStanding}
        ended={!!session.ended} onrefresh={requestRefresh} onvote={applyBallot} />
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
              <button class="primary" disabled={statementBusy || !statementContent.trim()}>提交发言 / 提问</button>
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

<JijiSupportWidget />

<style>
  /* 外部参会页：与债权申报门户同一视觉语言；原生控件外观来自 app.css 的 .ui-native。 */
  .roster-page { width: min(56rem, 100%); margin: 0 auto; padding: 2.5rem 1.25rem 4rem; display: grid; gap: 1rem; color: var(--text-1); }
  .roster-page.narrow { width: min(30rem, 100%); padding-top: 10vh; }
  .roster-page > :global(*) { min-width: 0; }
  .page-head { display: grid; gap: 0.25rem; }
  .page-head p { margin: 0; color: var(--text-2); font-size: var(--fs-md); }
  .eyebrow { color: var(--primary); font-size: var(--fs-xs); font-weight: 650; letter-spacing: 0.06em; }
  h1 { margin: 0; font-size: var(--fs-2xl); font-weight: 700; letter-spacing: -0.01em; line-height: 1.25; }
  p { margin: 0; }
  form, label { display: grid; gap: 0.4rem; }
  form { gap: 0.9rem; }
  label { color: var(--text-1); font-weight: 600; }
  .verify-card { padding: 1.4rem 1.5rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); box-shadow: var(--shadow-xs); }
  .verify-card :global(input) { min-height: 40px; font-size: var(--fs-md); }
  .verify-card > :global(button.primary) { width: 100%; min-height: 40px; font-size: var(--fs-md); }
  .notice { padding: 0.7rem 0.9rem; border: 1px solid color-mix(in srgb, var(--info) 25%, transparent); border-radius: var(--radius-control); background: var(--info-bg); color: var(--info); font-size: var(--fs-sm); }
  .recording-consent { display: flex; align-items: center; justify-content: flex-start; gap: 0.6rem; padding: 0.7rem 0.85rem; border: 1px solid var(--border-dark); border-radius: var(--radius-control); background: var(--surface-2); color: var(--text-1); font-size: var(--fs-md); font-weight: 600; cursor: pointer; }
  .recording-consent input { margin: 0; flex: none; width: 16px; height: 16px; }
  .state { display: flex; align-items: center; gap: 0.5rem; color: var(--text-2); font-size: var(--fs-md); }
  .state.live { color: var(--success); font-weight: 600; }
  .state.waiting { align-items: flex-start; padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); color: var(--text-1); font-weight: 600; line-height: 1.6; }
  .pulse { flex-shrink: 0; width: 0.55rem; height: 0.55rem; margin-top: 0.5rem; border-radius: 50%; background: var(--warning); animation: pulse 1.6s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: 0.35; } }
  .media { display: grid; gap: 0.5rem; }
  .media:empty { display: none; }
  video { width: 100%; max-height: 65vh; border-radius: var(--radius-card); background: var(--ink); }
  .controls { display: flex; flex-wrap: wrap; gap: 0.6rem; }
  .controls :global(button) { min-height: 36px; }
  .controls :global(.leave) { margin-left: auto; }
  .recording { position: sticky; top: 0.5rem; z-index: 2; display: flex; width: fit-content; align-items: center; gap: 0.5rem; padding: 0.4rem 0.85rem; border-radius: var(--radius-pill); background: #a40018; color: #fff; font-size: var(--fs-sm); font-weight: 650; box-shadow: var(--shadow-md); }
  .mic-level { display: inline-flex; align-self: center; width: 72px; height: 8px; border-radius: var(--radius-pill); background: var(--surface-2); overflow: hidden; }
  .mic-level span { display: block; height: 100%; background: var(--seed, var(--primary)); transition: width 80ms linear; }
  .transcribing { display: flex; width: fit-content; margin: 0; padding: 0.35rem 0.8rem; border-radius: var(--radius-pill); background: var(--seed-soft); color: var(--text-1); font-size: var(--fs-sm); font-weight: 600; }
  .recording .dot { width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--surface-2); animation: pulse 1.6s ease-in-out infinite; }
  .hint { color: var(--text-3); font-size: var(--fs-sm); line-height: 1.55; }
  .statement-box { display: grid; gap: 0.75rem; padding: 1.1rem 1.25rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); box-shadow: var(--shadow-xs); }
  .statement-box form > :global(button) { justify-self: start; }
  .statement-box ul { display: grid; gap: 0.5rem; margin: 0; padding: 0; list-style: none; }
  .statement-box li { display: grid; gap: 0.3rem; padding: 0.65rem 0.8rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); }
  .statement-box li p { white-space: pre-wrap; overflow-wrap: anywhere; }
  .statement-meta { display: flex; align-items: center; gap: 0.5rem; color: var(--text-3); font-size: var(--fs-xs); }
  .kind-tag { padding: 0.1rem 0.5rem; border-radius: var(--radius-pill); background: var(--info-bg); color: var(--info); font-weight: 600; }
  @media (prefers-reduced-motion: reduce) { .pulse, .recording .dot { animation: none; } }
  @media (pointer: coarse), (max-width: 640px) {
    .roster-page, .roster-page.narrow { padding-top: 1.25rem; }
    .roster-page :global(button) { min-height: 44px; }
    .controls :global(.leave) { margin-left: 0; }
    .verify-card { padding: 1.1rem 1rem; }
  }
</style>
