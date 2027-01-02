<script lang="ts">
  import { PublicationDeadline, silenceLocalAudio, type MuteReason } from "../../lib/meeting/publication-guard";
  import { localTimestamp } from "../../lib/local-time";
  import { getWebRuntimeConfig } from "../../runtime-config";
  import QuotaToast from "../../components/quota/QuotaToast.svelte";
  import RecordingIndicator from "./RecordingIndicator.svelte";
  import { recordingNotice } from "../../lib/meeting/recording-notice";
  import { meetingCatalog, meetingFeedback, rosterFieldText, rosterIdentityHintText, rosterIssueText, voterStandingText } from "../../lib/i18n/meeting";
  import JijiSupportWidget from "../../components/JijiSupportWidget.svelte";
  import PublicTurnstile from "../../components/PublicTurnstile.svelte";
  import WorkspaceLanguagePicker from "../../components/WorkspaceLanguagePicker.svelte";
  import { isFutureMeeting } from "../../lib/meeting/roster-display";
  import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";
  import { meetingZh } from "../../lib/i18n/meeting.zh";
  import { localeTag } from "../../lib/i18n/locale";
  import { selectPublicLocale } from "../../lib/i18n/public-locale";
  import { onMount, untrack } from "svelte";
  import { refreshBusyAttribute } from "../../lib/meeting/meeting-refresh-guard";
  import RosterMeetingPolls from "./RosterMeetingPolls.svelte";
  import type { Room, RemoteTrack, RemoteTrackPublication } from "livekit-client";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import {
    checkMeetingSupport,
    readMeetingSupportEnv,
  } from "../../lib/meeting/browser-support";
  import {
    clearRosterInvitation, createPublicRosterApi, restoreRosterInvitation,
    rosterExitMessage, rosterVerifyMessage, RosterRequestError, saveRosterInvitation,
    type parseRosterInvitation, type RosterPassStatus, type RosterSession, type RosterStatement, type RosterStatementKind,
  } from "../../lib/meeting/roster";
  import { isPollClosed, type RosterBallot, type RosterPoll } from "../../lib/meeting/roster-polls";
  import { connectRosterStream, rosterCookieOnStream, rosterStreamUrl, type RosterStream } from "../../lib/meeting/roster-stream";
  import { selectedMeetingSubscriptions } from "../../lib/meeting/sfu";
  import { watchMicLevel } from "../../lib/meeting/mic-level";
  import { deviceErrorText } from "../../lib/meeting/local-media";

  const copy = $derived($meetingCatalog.messages.rosterMeetingScreen);
  const feedbackCopy = $derived($meetingCatalog.messages.feedback);

  let initialProps: ReturnType<typeof parseRosterInvitation> = $props();
  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  const challengeRequired = import.meta.env.PROD || !!getWebRuntimeConfig()?.turnstileSiteKey?.trim();
  const initialInvitation = untrack(() => ({
    pass: initialProps.pass,
    checkLabel: initialProps.checkLabel,
    checkMode: initialProps.checkMode,
  }));
  const restoredInvitation = restoreRosterInvitation(safeSessionStorage(), initialInvitation);
  const { pass, checkLabel, checkMode, meetingId: initialMeetingId, slot } = restoredInvitation;
  const api = createPublicRosterApi(undefined, initialMeetingId, initialMeetingId ? slot : undefined);
  const supportEnv = readMeetingSupportEnv();
  const support = $derived(checkMeetingSupport(supportEnv, feedbackCopy));
  const browserBlocked = $derived(support.kind === "in-app" || !supportEnv.isSecureContext || !supportEnv.hasPeerConnection);
  const mobile = window.matchMedia("(pointer: coarse)").matches;
  let session = $state<RosterSession>();
  const attendeeLabel = $derived([session?.name, session?.identityHint
    ? rosterIdentityHintText(session.identityHint, $meetingCatalog.messages.rosterExports) : undefined].filter(Boolean).join(" · "));
  let restoring = $state(!!initialMeetingId);
  let checkingPass = $state(!!pass && !initialMeetingId);
  let passStatus = $state<RosterPassStatus>();
  let displayNow = $state(Date.now());
  const invalidPass = $derived(passStatus && passStatus.status !== "open"
    ? ($meetingCatalog.language === "zh" && passStatus.message) || feedbackCopy.roster[passStatus.status]
    : undefined);
  const title = $derived(session?.title ?? passStatus?.title ?? copy.rosterMeeting);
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
  let recordingInterrupted = $state(false);
  let connected = $state(false);
  let mediaDisconnected = $state(false);
  let mediaRecovered = $state(false);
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
  let mediaTrack: typeof import("livekit-client").Track;
  let stopped = false;
  let poller: AdaptivePoller | undefined;
  let stream: RosterStream | undefined;
  let ballotRevision = 0;
  let allowJoin = $state(true);
  let mediaTimer: ReturnType<typeof setTimeout> | undefined;
  let syncingMedia: symbol | undefined;
  let mutedFor = $state<MuteReason>();
  let permissionRevision = 0;
  const deadline = new PublicationDeadline(() => {
    if (!room) return;
    mutedFor = syncingMedia ? "speechUnconfirmed" : "speechExpired";
    handleMediaDisconnect();
  });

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
    deadline.clear();
    syncingMedia = undefined;
    permissionRevision++;
    clearTimeout(mediaTimer);
    const current = room;
    room = undefined;
    tracks = [];
    connected = false;
    needsAudio = false;
    canSpeak = raised = mic = false;
    stopLevel?.();
    stopLevel = undefined;
    if (current) silenceLocalAudio(current);
    void current?.disconnect(true).catch(() => undefined);
  }

  function handleMediaDisconnect() {
    allowJoin = false;
    detach();
    mediaDisconnected = true;
    error = "";
  }

  /**
   * 非自愿掉线后的自动回卷：发布重启窗口约十几秒，服务端恢复后准入即重建。
   * 限幅退避到 4 分钟上限，之后落回手动「重新连接」按钮；会议结束/被移出/
   * 需要录制同意等需人介入的状态立即退出。
   */
  // 所有自动重进共用一个取消信号与总截止时间：媒体掉线置起，会议终态
  // （session ended、被撤权、取票的终态 401/403/404）或用户退出即取消——
  // 结束只表现为 403 时同样停止，绝不空转到截止。
  let rejoinControl: { cancelled: boolean; deadline: number } | undefined;

  function cancelRejoin() {
    if (rejoinControl) rejoinControl.cancelled = true;
  }

  /**
   * 重进终态（截止或终态错误）：停掉所有定时器与轮询入口——重进退避链、名册轮询、
   * 名册流。页面保留断开提示与手动重连按钮，手动重连是用户重新发起，不属于后台活动。
   */
  function terminateRejoin() {
    cancelRejoin();
    poller?.stop();
    stream?.stop();
  }

  function autoRejoinMedia() {
    if (!rejoinControl || rejoinControl.cancelled || Date.now() >= rejoinControl.deadline) {
      rejoinControl = { cancelled: false, deadline: Date.now() + 240_000 };
    }
    const control = rejoinControl;
    let delay = 1_500;
    const attemptRejoin = async () => {
      for (;;) {
        await new Promise((resolve) => { setTimeout(resolve, delay); });
        if (control.cancelled || stopped || exit || !mediaDisconnected || room) return;
        if (session?.state !== "admitted" || session.ended || needsConsent) return;
        if (Date.now() >= control.deadline) {
          terminateRejoin();
          return;
        }
        allowJoin = true;
        await syncMedia();
        if (!mediaDisconnected || room) return;
        delay = Math.min(delay * 2, 12_000);
      }
    };
    void attemptRejoin();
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
    const message = next.ended ? copy.hostEnded : meetingFeedback(rosterExitMessage(next.state), meetingZh.feedback.roster, feedbackCopy.roster);
    if (message) {
      if (canSpeak && !next.ended) mutedFor = "speechRevoked";
      exit = message;
      error = "";
      allowJoin = false;
      cancelRejoin();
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
          ? copy.questionSubmitted
          : copy.statementSubmitted;
      }
    } catch (cause) {
      if (!stopped) {
        statementError = rosterIssueText(cause, copy.submitFailed, $meetingCatalog.language, feedbackCopy);
      }
    } finally {
      statementBusy = false;
    }
  }

  function meterMicrophone(current: Room) {
    stopLevel?.();
    stopLevel = undefined;
    const track = current.localParticipant.getTrackPublication(mediaTrack.Source.Microphone)?.track?.mediaStreamTrack;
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
    const track = local.getTrackPublication(mediaTrack.Source.Microphone)?.track;
    if (track) {
      track.stop();
      await local.unpublishTrack(track);
    }
  }

  function syncPermission(current: Room, withdrawn = false) {
    if (room !== current) return;
    const allowed = !withdrawn && current.localParticipant.permissions?.canPublish === true;
    if (canSpeak === allowed) return;
    permissionRevision++;
    canSpeak = allowed;
    raised = false;
    if (!allowed) {
      mutedFor = "speechRevoked";
      mic = false;
      void stopMicrophone(current).catch(() => undefined);
    }
  }

  async function toggleMic() {
    const current = room;
    if (!current || !canSpeak || micBusy || !deadline.check()) return;
    const revision = permissionRevision;
    micBusy = true;
    error = "";
    try {
      if (mic) await stopMicrophone(current);
      else await current.localParticipant.setMicrophoneEnabled(true);
      if (room !== current || !canSpeak || revision !== permissionRevision || !deadline.check()) await stopMicrophone(current);
      else {
        mic = current.localParticipant.isMicrophoneEnabled;
        if (mic) { mutedFor = undefined; meterMicrophone(current); }
      }
    } catch (failure) {
      if (room === current && canSpeak) error = deviceErrorText(failure, copy.microphone, feedbackCopy.deviceDetail);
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
      error = rosterIssueText(cause, copy.raiseHandFailed, $meetingCatalog.language, feedbackCopy);
    }
  }

  function updateLease(until: number) {
    if (deadline.arm(until)) scheduleMedia(Math.max(1_000, Math.min(30_000, until - Date.now() - 25_000)));
  }

  function scheduleMedia(delay: number) {
    clearTimeout(mediaTimer);
    mediaTimer = setTimeout(() => { void syncMedia(); }, delay);
  }

  function mediaCredentials() {
    return stream?.online ? stream.renewMedia(consent) : api.credentials(consent);
  }

  function canJoin() {
    return !stopped && !exit && allowJoin && session?.state === "admitted" && !needsConsent;
  }

  async function join() {
    // 核验和等候不需要媒体 SDK。慢网下载期间有可能撤回准入或开启录制，申请凭证前后都要再核对。
    const { Room, RoomEvent, Track } = await import("livekit-client");
    if (!canJoin()) return;
    const grant = await mediaCredentials();
    if (!canJoin()) return;
    mediaTrack = Track;
    if (grant.role !== "listener") throw new Error(copy.listenerOnly);
    const current = new Room({ adaptiveStream: true, dynacast: true, reconnectPolicy: { nextRetryDelayInMs: () => null } });
    room = current;
    recordingInterrupted = false;
    current.on(RoomEvent.RoomMetadataChanged, (metadata) => {
      if (current === room && recordingNotice(metadata) === "interrupted") recordingInterrupted = true;
    });
    for (const event of [RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected, RoomEvent.ActiveSpeakersChanged, RoomEvent.Reconnected] as const) {
      current.on(event, () => reconcile(current));
    }
    current.on(RoomEvent.AudioPlaybackStatusChanged, () => { needsAudio = !current.canPlaybackAudio; });
    current.on(RoomEvent.ParticipantPermissionsChanged, (_before, participant) => {
      if (participant === current.localParticipant) syncPermission(current);
    });
    current.on(RoomEvent.LocalTrackPublished, () => {
      if (room !== current || !canSpeak || !deadline.check()) silenceLocalAudio(current);
    });
    current.on(RoomEvent.Disconnected, () => {
      if (room !== current) return;
      handleMediaDisconnect();
      requestRefresh();
      autoRejoinMedia();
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
    if (room !== current) return;
    if (grant.recoveredAt) mediaRecovered = true;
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
    if (current && !deadline.check()) return;
    const sync = Symbol();
    syncingMedia = sync;
    try {
      if (!current) await join();
      else {
        const revision = permissionRevision;
        const grant = await mediaCredentials();
        if (room === current) {
          if (grant.rosterSpeaking === false && revision === permissionRevision) syncPermission(current, true);
          updateLease(grant.leaseExpiresAt);
        }
      }
    } catch (cause) {
      if (stopped || exit) return;
      if (current) {
        if (room !== current) return;
        if (isTerminalPollingError(cause)) {
          mutedFor = "speechRevoked";
          handleMediaDisconnect();
        } else if (deadline.check()) scheduleMedia(10_000);
        if (isTerminalPollingError(cause)) terminateRejoin();
      } else if (allowJoin) {
        if (isTerminalPollingError(cause)) {
          handleMediaDisconnect();
          terminateRejoin();
        }
        else {
          error = rosterIssueText(cause, copy.waitingForMedia, $meetingCatalog.language, feedbackCopy);
          if (stream?.online && !(cause instanceof RosterRequestError && (cause.status === 409 || cause.status === 423))) {
            scheduleMedia(6_000);
          }
        }
      }
    } finally {
      if (syncingMedia === sync) syncingMedia = undefined;
    }
  }

  function sessionDenied() {
    if (!session) return;
    cancelRejoin();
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
      else syncError = copy.syncFailed;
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
      const message = meetingFeedback(rosterVerifyMessage(cause), meetingZh.feedback.roster, feedbackCopy.roster);
      if (cause instanceof RosterRequestError && cause.code === "meeting_closed") passStatus = { ...passStatus, status: "closed", message };
      else error = message;
    } finally {
      if (!session && !stopped) resetTurnstile();
      busy = false;
    }
  }

  onMount(() => {
    const inspection = new AbortController();
    const displayClock = setInterval(() => { displayNow = Date.now(); }, 1_000);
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
      clearInterval(displayClock);
      inspection.abort();
      stopLevel?.();
      stream?.stop();
      detach();
      poller?.destroy();
    };
  });
</script>

<QuotaToast />

<svelte:document onvisibilitychange={() => deadline.check()} />
<svelte:head>
  <title>{title}{attendeeLabel ? ` · ${attendeeLabel}` : ""}</title>
</svelte:head>

<main lang={localeTag($meetingCatalog.language)} data-refresh-busy={refreshBusyAttribute(
    !!session && !exit && !session.ended && (session.state === "admitted" || !!session.transcribing))}
    class="ui-native roster-page" class:narrow={!session && !!pass}>
  <header class="page-head">
    <span class="eyebrow">{copy.pageTitle}</span>
    <WorkspaceLanguagePicker onselect={selectPublicLocale} />
    <h1>{title}</h1>
    {#if attendeeLabel}<p>{attendeeLabel}</p>{/if}
    {#if !session && passStatus?.status === "open" && passStatus.scheduledAt && isFutureMeeting(passStatus.scheduledAt, displayNow)}
      <p>{copy.earlyEntry} <time datetime={passStatus.scheduledAt}>{localTimestamp(passStatus.scheduledAt)}</time></p>
    {/if}
  </header>
  {#if !session && invalidPass}
    <p class="notice" role="alert">{invalidPass}</p>
  {:else if checkingPass}
    <p role="status">{copy.checkingPass}</p>
  {:else if support.kind === "in-app"}
    <p role="alert">{feedbackCopy.browser[support.app]}{copy.embeddedBrowserNotice} {feedbackCopy.openSystemBrowser}</p>
  {:else if browserBlocked && support.kind === "unsupported"}
    <p role="alert">{support.reason}{copy.supportedBrowsers}</p>
  {:else if exit && !(session?.ended && session?.canReadReceipt)}
    <p role="alert">{exit}</p>
  {:else if session}
    {#if exit}<p role="status">{exit}</p>{/if}
    {#if session.voterStanding}
      <p class="notice">
        {#if session.ended}<strong>{copy.currentVotingBasis}</strong><br />{/if}
        {voterStandingText(session.voterStanding, $meetingCatalog.language, $meetingCatalog.messages.voting)}
      </p>
    {/if}
    <RecordingIndicator active={!!session.recording && connected} interrupted={!!session.recording && (!!session.recordingInterrupted || recordingInterrupted)}
      activeLabel={copy.recording} interruptedLabel={copy.recordingInterrupted} />
    {#if session.transcribing && connected}
      <p class="transcribing" role="status">{copy.transcribing}</p>
      {#if session.transcriptionPaused}
        <p class="notice" role="alert">{copy.transcriptionInterrupted}</p>
      {/if}
    {/if}
    {#if needsConsent}
      <p class="notice">{copy.recordingDisclosure}</p>
      <label class="recording-consent"><input type="checkbox" bind:checked={consent} onchange={() => void syncMedia()} /> {copy.recordingConsent}</label>
    {/if}
    {#if session.state === "waiting"}
      <p class="state waiting" role="status"><span class="pulse" aria-hidden="true"></span>{copy.awaitingAdmission}</p>
    {:else if !session.ended}
      {#if connected}
        <p class="state live" role="status">{copy.connectedPrefix} {canSpeak ? copy.canSpeak : raised ? copy.handRaised : copy.listenOnly}</p>
        <div class="media">
          {#each tracks as track (track)}
            {#if track.kind === "video"}
              <video use:attach={track} autoplay playsinline aria-label={copy.meetingVideo}></video>
            {:else}
              <audio use:attach={track} autoplay></audio>
            {/if}
          {/each}
        </div>
        <div class="controls">
          {#if canSpeak}
            <button disabled={micBusy} aria-pressed={mic} onclick={() => void toggleMic()}>{mic ? copy.muteMic : copy.unmuteMic}</button>
            {#if mic}
              <span class="mic-level" role="meter" aria-label={copy.micLevel} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(level * 100)}
                title={level > 0.05 ? copy.micDetected : copy.micNotDetected}><span style:width={`${Math.round(level * 100)}%`}></span></span>
            {/if}
          {:else}
            <button class="primary" disabled={raised} onclick={() => void raiseHand()}>{copy.raiseHand}</button>
          {/if}
          {#if needsAudio}<button onclick={() => void room?.startAudio().catch(() => undefined)}>{copy.enableSound}</button>{/if}
          <button aria-pressed={audioOnly} onclick={() => { audioOnly = !audioOnly; if (room) reconcile(room); }}>
            {audioOnly ? copy.resumeVideo : copy.audioOnly}
          </button>
          <button class="danger leave" onclick={() => { allowJoin = false; detach(); }}>{copy.leave}</button>
        </div>
      {:else if !needsConsent}
        {#if allowJoin}
          <p role="status">{copy.connectingMedia}</p>
        {:else}
          {#if mediaRecovered}
            <p role="status">{copy.mediaRecovered}</p>
          {/if}
          {#if mediaDisconnected}
            <p role="alert">{copy.mediaDisconnected}</p>
          {/if}
          <button class="primary" onclick={() => { error = ""; allowJoin = true; void syncMedia(); }}>{copy.reconnect}</button>
        {/if}
      {/if}
    {/if}
  {:else if restoring}
    <p role="status">{copy.restoringSession}</p>
  {:else if pass}
    <form class="verify-card" onsubmit={verify}>
      <label>{copy.accessCode} <span class="required-mark" aria-hidden="true">*</span> <input required inputmode="numeric" pattern={"[0-9]{6,32}"} autocomplete="off" bind:value={code} /></label>
      <label>{rosterFieldText(checkLabel, checkMode, $meetingCatalog.language, feedbackCopy)}{#if checkMode}<span class="required-mark" aria-hidden="true">*</span>{/if} <input type="password" required={!!checkMode} maxlength="512" autocomplete="off" bind:value={check} /></label>
      <p class="hint">
        {#if checkMode === "suffix4"}
          {copy.checkPrefix}{checkLabel || copy.documentNumber}{copy.suffix4Hint}
        {:else if checkMode === "full"}
          {copy.checkPrefix}{checkLabel || copy.verificationInfo}{copy.fullCheckHint}
        {:else}
          {copy.optionalCheckHint}
        {/if}
      </p>
      <PublicTurnstile action={PUBLIC_ACTION.roster} language={$meetingCatalog.language} copy={feedbackCopy.verification} bind:token={turnstileToken} bind:reset={resetTurnstile} />
      <button class="primary" disabled={busy || (challengeRequired && !turnstileToken)}>{copy.verifyAndJoin}</button>
    </form>
  {:else}
    <p role="alert">{copy.missingPass}</p>
  {/if}
  {#if session && (session.ended ? session.canReadReceipt : session.state === "admitted" && !exit && !needsConsent)}
    {#key session.meetingId}
      <RosterMeetingPolls {api} {polls} attendeeName={session.name} voterStanding={session.voterStanding}
        ended={!!session.ended} onrefresh={requestRefresh} onvote={applyBallot} />
      {#if !session.ended || statements.length}
        <section class="statement-box" aria-label={copy.statementsAndQuestions}>
          <h2>{copy.statementChannel}</h2>
          {#if !session.ended}
            <p class="hint">{copy.statementChannelHint}</p>
            <form onsubmit={submitWrittenStatement}>
              <label>{copy.submissionType}
                <select bind:value={statementKind} disabled={statementBusy} onchange={() => { statementAttemptId = ""; }}>
                  <option value="question">{copy.question}</option>
                  <option value="statement">{copy.statement}</option>
                </select>
              </label>
              <label>{copy.contents}
                <textarea
                  required
                  rows={3}
                  maxlength="2000"
                  bind:value={statementContent}
                  disabled={statementBusy}
                  oninput={() => { statementAttemptId = ""; }}
                  placeholder={copy.contentPlaceholder}
                ></textarea>
              </label>
              <button class="primary" disabled={statementBusy || !statementContent.trim()}>{copy.submitStatement}</button>
            </form>
            {#if statementError}<p role="alert">{statementError}</p>{/if}
            {#if statementNotice}<p role="status">{statementNotice}</p>{/if}
          {/if}
          {#if statements.length}
            <h3>{copy.submissionHistory}</h3>
            <ul>
              {#each statements as item (item.id)}
                <li>
                  <div class="statement-meta">
                    <span class="kind-tag">{item.kind === "question" ? copy.question : copy.statement}</span>
                    <time datetime={item.created_at}>{localTimestamp(item.created_at)}</time>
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
  {#if mutedFor}<p role="status">{$meetingCatalog.messages.privateMeeting[mutedFor]}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if syncError}<p role="alert">{syncError}</p>{/if}
</main>

<JijiSupportWidget mobileFooter={!session || session.state === "waiting"} catalog={meetingCatalog} />

<style>
  /* 外部参会页：与债权申报门户同一视觉语言；原生控件外观来自 app.css 的 .ui-native。 */
  .roster-page { width: min(56rem, 100%); margin: 0 auto; padding: 2.5rem 1.25rem 4rem; display: grid; gap: 1rem; color: var(--text-1); }
  .roster-page.narrow { width: min(30rem, 100%); padding-top: 10vh; }
  .roster-page > :global(*) { min-width: 0; }
  .page-head { display: grid; gap: 0.25rem; overflow-wrap: anywhere; }
  .page-head p { margin: 0; color: var(--text-2); font-size: var(--fs-md); }
  .eyebrow { color: var(--primary); font-size: var(--fs-xs); font-weight: 650; letter-spacing: 0.06em; }
  h1 { margin: 0; font-size: var(--fs-2xl); font-weight: 700; letter-spacing: -0.01em; line-height: 1.25; }
  p { margin: 0; }
  form, label { display: grid; gap: 0.4rem; }
  form { gap: 0.9rem; }
  label { color: var(--text-1); font-weight: 600; }
  .required-mark { color: var(--error); font-weight: 700; }
  .verify-card { padding: 1.4rem 1.5rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); box-shadow: var(--shadow-xs); }
  .verify-card :global(input) { min-height: 40px; font-size: var(--fs-md); }
  @media (pointer: coarse) {
    .verify-card :global(input) { font-size: max(16px, var(--fs-md)); }
  }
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
  .mic-level { display: inline-flex; align-self: center; width: 72px; height: 8px; border-radius: var(--radius-pill); background: var(--surface-2); overflow: hidden; }
  .mic-level span { display: block; height: 100%; background: var(--seed, var(--primary)); transition: width 80ms linear; }
  .transcribing { display: flex; width: fit-content; margin: 0; padding: 0.35rem 0.8rem; border-radius: var(--radius-pill); background: var(--seed-soft); color: var(--text-1); font-size: var(--fs-sm); font-weight: 600; }
  .hint { color: var(--text-3); font-size: var(--fs-sm); line-height: 1.55; }
  .statement-box { display: grid; gap: 0.75rem; padding: 1.1rem 1.25rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); box-shadow: var(--shadow-xs); }
  .statement-box form > :global(button) { justify-self: start; }
  .statement-box ul { display: grid; gap: 0.5rem; margin: 0; padding: 0; list-style: none; }
  .statement-box li { display: grid; gap: 0.3rem; padding: 0.65rem 0.8rem; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface); }
  .statement-box li p { white-space: pre-wrap; overflow-wrap: anywhere; }
  .statement-meta { display: flex; align-items: center; gap: 0.5rem; color: var(--text-3); font-size: var(--fs-xs); }
  .kind-tag { padding: 0.1rem 0.5rem; border-radius: var(--radius-pill); background: var(--info-bg); color: var(--info); font-weight: 600; }
  @media (prefers-reduced-motion: reduce) { .pulse { animation: none; } }
  @media (pointer: coarse), (max-width: 640px) {
    .roster-page, .roster-page.narrow { padding-top: 1.25rem; }
    .roster-page :global(button) { min-height: 44px; }
    .controls :global(.leave) { margin-left: 0; }
    .verify-card { padding: 1.1rem 1rem; }
  }
</style>
