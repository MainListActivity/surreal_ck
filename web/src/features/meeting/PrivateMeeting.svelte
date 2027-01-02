<script lang="ts">
  import RecordingDisclosure from "./RecordingDisclosure.svelte";
  import RecordingIndicator from "./RecordingIndicator.svelte";
  import { PublicationDeadline, silenceLocalAudio, type MuteReason } from "../../lib/meeting/publication-guard";
  import { retireLostMedia, sfuReconnectPolicy } from "../../lib/meeting/sfu-reconnect";
  import { leaseDelay } from "../../lib/meeting/lease-delay";
  import { recordingNotice } from "../../lib/meeting/recording-notice";
  import { meetingCatalog } from "../../lib/i18n/meeting";
  import { onDestroy, onMount } from "svelte";
  import {
    DisconnectReason, Room, RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication,
  } from "livekit-client";
  import { MEETING_SFU_PUBLICATION_NOTICE, type MeetingSfuCredentials, type MeetingSfuParticipant, type MeetingSfuRole } from "@surreal-ck/shared";
  import { loadMemberRows } from "../../lib/members-data";
  import { getSurreal } from "../../lib/surreal";
  import { createAdaptivePoller, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { fetchMeetingIce } from "../../lib/meeting/ice";
  import {
    meetingSfuApi, selectedMeetingSubscriptions, SfuRequestError, type MeetingRecordingState, type MeetingTranscriptSegment,
    type MeetingTranscriptLive, transcriptStreamUrl,
  } from "../../lib/meeting/sfu";
  import { MeetingTranscriber } from "../../lib/meeting/meeting-transcriber";
  import { localeTag } from "../../lib/i18n/locale";
  import { deviceErrorText } from "../../lib/meeting/local-media";
  import { TranscriptSocket, type TranscriptIssue } from "../../lib/meeting/transcript-socket";
  import { transcriptToText } from "../../lib/meeting/transcript-text";
  import { MeetingNoteRecorder } from "../../lib/meeting/meeting-note-recorder";
  import { createMeetingLeaveGuard, refreshBusyAttribute } from "../../lib/meeting/meeting-refresh-guard";
  import {
    defaultNoteTitle, openMeetingNote, requestMinutes, saveUtterances, updateMeetingNote, type MeetingNoteParticipant,
  } from "../../lib/meeting/meeting-notes";

  const copy = $derived($meetingCatalog.messages.privateMeeting);
  const feedbackCopy = $derived($meetingCatalog.messages.feedback);

  let { initialRoom, initialSeats, maxSeats, onback, rosterManaged = false, meetingTitle = "" }: {
    initialRoom: string; initialSeats: number; maxSeats: number; onback: () => void; rosterManaged?: boolean;
    /** 名册会议标题，作为会议记录的默认名称。 */
    meetingTitle?: string;
  } = $props();
  let inputId = $state("");
  let mediaRecovered = $state(false);
  let seats = $state(10);
  let roomId = $state("");
  let consentRoom = $state("");
  let recording = $state(false);
  let recordingInterrupted = $state(false);
  let recordingStopped = $state(false);
  let consentRequired = $state(false);
  let role = $state<MeetingSfuRole>("listener");
  const canSpeak = $derived(role === "host" || role === "speaker");
  // A durable re-authorization is not a live microphone or a transport grant.
  let publicationPromptEpoch = $state<number | undefined>(undefined);
  let publicationNeedsReconnect = $state(false);
  let publicationRevision = 0;
  let lastPublicationNudge: string | undefined;
  let queuedPublicationNudge = false;
  let attendeeReadRevision = 0;
  let status = $state<"idle" | "connected" | "reconnecting">("idle");
  let leaseNudge: ReturnType<typeof setInterval> | undefined;
  let busy = $state(false);
  let error = $state("");
  let feedback = $state("");
  // 当前会议/身份的停止发布提示独立于一般错误，避免后续确认清除其他操作的错误。
  let publicationNotice = $state<{ identity: string; state: "pending" | "confirmed" } | undefined>(undefined);
  let audioOnly = $state(false);
  let needsAudio = $state(false);
  let mic = $state(false);
  let camera = $state(false);
  let screen = $state(false);
  let tracks = $state<RemoteTrack[]>([]);
  let attendees = $state<MeetingSfuParticipant[]>([]);
  let contacts = $state<{ subject: string; display_name?: string | null; email: string }[]>([]);
  let inviteSubject = $state("");
  let inviteRole = $state<"speaker" | "listener">("listener");
  const mobile = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  // 实时转写：主持人浏览器采集各发言人音轨上传，所有参会成员轮询读取文字。
  let transcriptionAvailable = $state(false);
  let transcribing = $state(false);
  let segments = $state<MeetingTranscriptSegment[]>([]);
  let liveLines = $state<MeetingTranscriptLive[]>([]);
  let transcriptError = $state<TranscriptIssue | "captureFailed" | "">("");
  // 转写已开启但音频通道尚未接通提供方：此窗内发言不会被记录，须显式提示。
  let transcriptStarting = $state(false);
  let transcriptList = $state<HTMLOListElement>();
  let transcriber: MeetingTranscriber | undefined;
  let transcriptSocket: TranscriptSocket | undefined;
  let transcriptPoller: AdaptivePoller | undefined;
  let transcriptSeq = 0;
  // 会议记录：主持人端把定稿发言写入工作区数据库，结束时请求生成 AI 纪要。
  let recorder: MeetingNoteRecorder | undefined;
  let noting = $state(false);
  let noteStatus = $state<"" | "saving" | "saveDetailsFailed" | "interrupted">("");
  let noteTitle = $state("");
  // 落库管线看门狗：轮询静默超过阈值先重启订阅（自动重建），再持续沉默则亮「纪要记录已中断」并上报。
  let lastTranscriptFrameAt = 0;
  let noteWatchdog: ReturnType<typeof setInterval> | undefined;
  let persistenceAlerted = false;
  let noteContext = $state("");
  // 刷新保护：会议或转写进行中时禁止更新提示栏直接刷新；还有没写入的会议记录时，关闭或刷新页面前提醒。
  const leaveGuard = createMeetingLeaveGuard(typeof window === "undefined" ? undefined : window);
  const noteRecorders = new Set<MeetingNoteRecorder>();
  const pendingRecorders = $state(new Set<MeetingNoteRecorder>());
  let noteMetaSaving = $state(false);
  let savedNoteMeta = $state<{ title: string; context: string }>();
  const refreshBusy = $derived(status !== "idle" || transcribing || transcriptStarting);
  const noteMetaDirty = $derived(noting && !!savedNoteMeta
    && (noteTitle !== savedNoteMeta.title || noteContext !== savedNoteMeta.context));
  const notesUnwritten = $derived(pendingRecorders.size > 0 || noteMetaSaving || noteMetaDirty);
  $effect(() => { leaveGuard.set(notesUnwritten); });

  let room: Room | undefined;
  let offlineTimer: ReturnType<typeof setTimeout> | undefined;
  let rebuilding: Room | undefined;
  function offline() {
    const current = room;
    if (!current || offlineTimer || rebuilding) return;
    offlineTimer = setTimeout(() => {
      offlineTimer = undefined;
      if (room === current && !destroyed && navigator.onLine === false && deadline.check()
        && retireLostMedia(current)) rebuilding = current;
    }, 18_000);
  }
  function online() {
    clearTimeout(offlineTimer);
    offlineTimer = undefined;
    void refreshLease();
  }
  let rtcConfig: RTCConfiguration = {};
  let destroyed = false;
  let leaseUntil = 0;
  let renewing: Room | undefined;
  let mutedFor = $state<MuteReason>();
  const deadline = new PublicationDeadline(() => {
    if (!room) return;
    mutedFor = renewing === room || renewalFailed ? "speechUnconfirmed" : "speechExpired";
    silenceLocalAudio(room);
    disconnect();
  });
  let renewalFailed = false;
  function withdraw(current: Room) {
    publicationRevision++;
    publicationPromptEpoch = undefined;
    publicationNeedsReconnect = false;
    role = "listener";
    mutedFor = "speechRevoked";
    silenceLocalAudio(current);
    mic = false;
  }
  let attempt = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let recordingPoller: AdaptivePoller | undefined;
  let recordingRevision = 0;

  $effect(() => { inputId = initialRoom; });
  $effect(() => { seats = Math.min(Math.max(1, initialSeats || 10), maxSeats || 10); });

  onMount(() => { if (rosterManaged) void run(() => enter(initialRoom)); });

  function reconcile(current: Room) {
    const publications: RemoteTrackPublication[] = [];
    const candidates = [];
    for (const person of current.remoteParticipants.values()) {
      for (const publication of person.trackPublications.values()) {
        if (publication.isMuted) {
          if (publication.isDesired) publication.setSubscribed(false);
          continue;
        }
        publications.push(publication);
        candidates.push({
          id: publication.trackSid, identity: person.identity, source: publication.source,
          host: person.metadata === "host",
        });
      }
    }
    const wanted = selectedMeetingSubscriptions(
      candidates, current.activeSpeakers.map((person) => person.identity), audioOnly ? "audio" : mobile ? "mobile" : "desktop",
    );
    for (const publication of publications) {
      const subscribe = wanted.has(publication.trackSid);
      if (publication.isDesired !== subscribe) publication.setSubscribed(subscribe);
    }
    tracks = publications.flatMap((p) => wanted.has(p.trackSid) && p.track ? [p.track] : []);
    syncTranscriber(current);
  }

  /** 主持人端：本人麦克风 + 已订阅的他人麦克风，各作为一位发言人交给转写器。 */
  function syncTranscriber(current: Room) {
    if (!transcriber || room !== current) return;
    const sources: { speaker: string; track: MediaStreamTrack }[] = [];
    const own = current.localParticipant.getTrackPublication(Track.Source.Microphone)?.track?.mediaStreamTrack;
    if (own && current.localParticipant.isMicrophoneEnabled) sources.push({ speaker: current.localParticipant.identity, track: own });
    for (const person of current.remoteParticipants.values()) {
      const publication = person.getTrackPublication(Track.Source.Microphone);
      const track = publication && !publication.isMuted ? publication.track?.mediaStreamTrack : undefined;
      if (track) sources.push({ speaker: person.identity, track });
    }
    void transcriber.sync(sources).catch(() => {
      transcriptError = "captureFailed";
    });
  }

  function addSegments(list: MeetingTranscriptSegment[]) {
    const fresh = list.filter((segment) => segment.seq > transcriptSeq && !segments.some((item) => item.seq === segment.seq));
    if (!fresh.length) return;
    if (role === "host") recorder?.add(fresh);
    segments = [...segments, ...fresh].sort((a, b) => a.seq - b.seq).slice(-400);
    transcriptSeq = Math.max(transcriptSeq, ...fresh.map((segment) => segment.seq));
    queueMicrotask(() => transcriptList?.lastElementChild?.scrollIntoView({ block: "nearest" }));
  }

  function startTranscriptPoller(current: Room, id: string) {
    transcriptPoller?.destroy();
    segments = [];
    liveLines = [];
    transcriptSeq = 0;
    lastTranscriptFrameAt = Date.now();
    let streamed = true;
    transcriptPoller = createAdaptivePoller({
      pauseOffline: true,
      getIntervalMs: () => status !== "connected" ? null : streamed || transcribing ? 1_000 : 15_000,
      refresh: async (signal) => {
        streamed = await meetingSfuApi.watchTranscript(id, transcriptSeq, signal, (state) => {
          if (signal.aborted || room !== current) return;
          lastTranscriptFrameAt = Date.now();
          if (noteStatus === "interrupted") noteStatus = "";
          transcribing = state.transcribing;
          addSegments(state.segments);
          if (recorder?.pending) void recorder.flush();
          liveLines = transcribing ? state.live ?? [] : [];
          if (!transcribing && transcriber) { transcriptStarting = false; stopTranscriber(); }
          // 主持人重连或刷新后，服务端仍在转写则自动恢复本地采集。
          if (transcribing && !transcriber && role === "host") startTranscriber(current, id);
        });
      },
    });
    transcriptPoller.restart();
  }

  // 转写订阅是全房唯一的定稿发言来源：它在重连窗内可能被判停（interval 归 null 或撞 401/403 终态），
  // 而采集走独立 socket 不受影响——服务端照常定稿、他人可见，主持人端落库却静默饿死。
  // 看门狗按「转写中且已连接却长时间读不到转写帧」判定管线断开：先自动重建（重启订阅），
  // 重建后持续沉默则亮中断提示并上报一次 ops_alert。
  function noteWatchdogTick(id: string) {
    if (destroyed || role !== "host" || !recorder || !transcribing || status !== "connected") return;
    const silenceMs = Date.now() - lastTranscriptFrameAt;
    if (silenceMs > 30_000) transcriptPoller?.restart();
    if (silenceMs > 60_000) {
      noteStatus = "interrupted";
      if (!persistenceAlerted) {
        persistenceAlerted = true;
        void meetingSfuApi.reportTranscriptionPersistenceInterrupted(id).catch(() => undefined);
      }
    }
  }

  function noteParticipants(): MeetingNoteParticipant[] {
    return attendees.filter((person) => !person.revoked).map((person) => ({ id: person.id, name: person.name, role: person.role }));
  }

  /** 主持人开启（或恢复）转写时为本场会议建档。 */
  function ensureRecorder(id: string) {
    if (role !== "host" || recorder) return;
    const conn = getSurreal();
    const kind = rosterManaged ? "roster" : "private";
    noteTitle ||= meetingTitle.trim() || defaultNoteTitle(kind, new Date(), $meetingCatalog.messages.notesExport, $meetingCatalog.language);
    let recorderCreated: MeetingNoteRecorder | undefined;
    recorderCreated = recorder = new MeetingNoteRecorder({
      room: id, kind, title: noteTitle,
      onstatus: (message) => { noteStatus = message; },
      onpending: (pending) => { if (recorderCreated) trackRecorder(recorderCreated, pending); },
      store: {
        open: (input) => openMeetingNote(conn, input),
        save: (room, list) => saveUtterances(conn, room, list),
        update: (room, patch) => updateMeetingNote(conn, room, patch),
        minutes: (room) => requestMinutes(room, $meetingCatalog.language),
      },
    });
    recorder.participants(noteParticipants());
    recorder.start();
    noteRecorders.add(recorder);
    savedNoteMeta = { title: noteTitle, context: noteContext };
    noting = true;
  }

  async function saveNoteMeta() {
    const current = recorder;
    if (!current || !roomId) return;
    const draft = { title: noteTitle, context: noteContext };
    noteMetaSaving = true;
    await current.flush();
    await updateMeetingNote(getSurreal(), roomId, { title: noteTitle.trim() || defaultNoteTitle(rosterManaged ? "roster" : "private", new Date(), $meetingCatalog.messages.notesExport, $meetingCatalog.language), context: noteContext })
      .then(() => { noteStatus = ""; savedNoteMeta = draft; }, () => { noteStatus = "saveDetailsFailed"; })
      .finally(() => { noteMetaSaving = false; });
  }

  /** 登记记录器的未写入状态；已交出的记录器写完后从跟踪集合移除。 */
  function trackRecorder(target: MeetingNoteRecorder, pending: boolean) {
    if (pending) pendingRecorders.add(target);
    else {
      pendingRecorders.delete(target);
      if (recorder !== target) noteRecorders.delete(target);
    }
  }

  /**
   * 交出记录器（停止转写、结束会议、离开或组件卸载）后继续跟踪：
   * 仍有没写入的记录就保持离开提醒，并定时重试写入，写完即解除。
   */
  function releaseRecorder(target: MeetingNoteRecorder) {
    if (target.unwritten) {
      pendingRecorders.add(target);
      scheduleReleasedRetry();
    } else {
      pendingRecorders.delete(target);
      noteRecorders.delete(target);
    }
  }

  let releasedRetry: ReturnType<typeof setTimeout> | undefined;
  function scheduleReleasedRetry() {
    if (releasedRetry || destroyed) return;
    releasedRetry = setTimeout(() => {
      releasedRetry = undefined;
      const released = [...noteRecorders].filter((item) => item !== recorder && pendingRecorders.has(item));
      if (!released.length) return;
      void Promise.all(released.map((item) => item.flush())).finally(() => {
        if (released.some((item) => pendingRecorders.has(item))) scheduleReleasedRetry();
      });
    }, 5_000);
  }

  /** 停止转写或结束会议：取回最后的定稿、写完记录并请求生成纪要。 */
  async function finishNote(id: string) {
    const current = recorder;
    if (!current) return;
    recorder = undefined;
    noting = false;
    try {
      // 还有人「正在说」时，最后一句的定稿通常在几秒内到达，稍等再取。
      if (liveLines.length) await new Promise((resolve) => setTimeout(resolve, 4_000));
      const last = await meetingSfuApi.transcript(id, transcriptSeq).catch(() => undefined);
      if (last) current.add(last.segments);
      const result = await current.finish();
      if (result === "requested") feedback = copy.minutesRequested;
      else if (result === "failed") error = copy.minutesRequestFailed;
    } finally {
      releaseRecorder(current);
    }
  }

  function startTranscriber(current: Room, id: string) {
    stopTranscriber();
    // 采集通道每次都需重新证明：ticket→socket→提供方挂轨接通前，窗内发言不会入录。
    transcriptStarting = true;
    transcriptError = "";
    ensureRecorder(id);
    const socket = new TranscriptSocket({
      ticket: async () => (await meetingSfuApi.transcriptTicket(id)).ticket,
      url: transcriptStreamUrl,
      speakers: () => transcriber?.speakers() ?? [],
      onerror: (message) => { if (room === current) { transcriptError = message; transcriptStarting = false; } },
      onrecover: () => {
        if (room !== current) return;
        transcriptStarting = false;
        if (transcriptError === "unavailable") transcriptError = "";
      },
      oninterrupt: () => { if (room === current) transcriptStarting = true; },
      fatal: (cause) => cause instanceof SfuRequestError && [401, 403, 409, 503].includes(cause.status) && cause.code !== "hono-origin-unreachable",
    });
    transcriptSocket = socket;
    transcriber = new MeetingTranscriber(socket);
    syncTranscriber(current);
  }

  function stopTranscriber() {
    transcriber?.stop();
    transcriber = undefined;
    transcriptSocket?.close();
    transcriptSocket = undefined;
  }

  async function changeTranscription(active: boolean) {
    const current = room;
    if (!current) return;
    const id = roomId;
    if (!active) await finishNote(id);
    // 点击即刻进入启动态：POST 在途期间通道不可能接通，提示与按钮忙碌态同步出现。
    if (active) transcriptStarting = true;
    let state: MeetingRecordingState;
    try {
      state = await (active ? meetingSfuApi.startTranscription(id) : meetingSfuApi.stopTranscription(id));
    } catch (error) {
      if (room === current) transcriptStarting = false;
      throw error;
    }
    if (room !== current) return;
    recordingRevision++;
    transcribing = state.transcribing === true;
    if (transcribing) startTranscriber(current, id);
    else { transcriptStarting = false; stopTranscriber(); }
    transcriptPoller?.restart();
  }

  function downloadTranscript() {
    const blob = new Blob([transcriptToText(segments, $meetingCatalog.language, $meetingCatalog.messages.notesExport)], { type: "text/plain;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = copy.transcriptFilename(new Date().toISOString().slice(0, 10));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
  }

  function attach(element: HTMLMediaElement, track: RemoteTrack) {
    track.attach(element);
    return { destroy: () => track.detach(element) };
  }

  function applyLease(grant: MeetingSfuCredentials, existing = false) {
    if (!deadline.arm(grant.leaseExpiresAt)) return;
    renewalFailed = false;
    if (existing && room && (role === "speaker" || role === "host") &&
      (grant.role === "listener" || grant.role === "cohost" || grant.publicationEpoch !== publicationPromptEpoch)) {
      withdraw(room);
    }
    const allowed = grant.role === "speaker" && grant.publicationEpoch !== undefined;
    // The existing transport was admitted as listener. Merely reading a new
    // speaker grant cannot enable a device or grant publishing on that transport.
    publicationNeedsReconnect = allowed && existing && role === "listener";
    publicationPromptEpoch = allowed ? grant.publicationEpoch : undefined;
    role = publicationNeedsReconnect ? "listener" : grant.role;
    leaseUntil = grant.leaseExpiresAt;
    if (grant.recoveredAt) mediaRecovered = true;
  }

  function scheduleLease(failed = false) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { void refreshLease(); }, leaseDelay(leaseUntil, Date.now(), failed));
  }

  async function refreshLease() {
    const current = room;
    if (!current || renewing === current || !deadline.check()) return;
    renewing = current;
    const revision = publicationRevision;
    try {
      const grant = await meetingSfuApi.credentials(roomId, recording && consentRoom === roomId);
      if (current !== room) return;
      if (revision !== publicationRevision) {
        // A newer real permission event won; re-read instead of applying a late grant.
        queuedPublicationNudge = true;
        return;
      }
      applyLease(grant, true);
      // LiveKit 在 ICE restart 和重新建连时读取 connect 所持的配置对象。
      // 更新同一对象，不中断现有媒体，也不重复申请麦克风。
      if (room === current && grant.ice) rtcConfig.iceServers = grant.ice.iceServers;
      if (room !== current) return;
      scheduleLease();
      if (role === "host" && !rosterManaged) void refreshAttendees();
    } catch (cause) {
      if (current !== room) return;
      renewalFailed = true;
      if (!deadline.check()) return;
      if (cause instanceof SfuRequestError && [401, 403, 404].includes(cause.status)) {
        mutedFor = "speechRevoked";
        silenceLocalAudio(current);
        error = copy.sessionUnavailable;
        disconnect();
      } else if (!leaseNudge) scheduleLease(true);
    } finally {
      if (renewing === current) renewing = undefined;
      if (current === room && queuedPublicationNudge) {
        queuedPublicationNudge = false;
        void refreshLease();
      }
    }
  }

  async function enter(id: string, connectionAttempt = ++attempt, retry = false) {
    const state = await meetingSfuApi.recording(id);
    if (destroyed || attempt !== connectionAttempt) return;
    applyRecording(state);
    if (consentRequired && consentRoom !== id) {
      roomId = id;
      return;
    }
    const grant = await meetingSfuApi.credentials(id, consentRequired && consentRoom === id).catch((cause: unknown) => {
      if (cause instanceof SfuRequestError && cause.code === "meeting-recording-consent-required") {
        if (!destroyed && attempt === connectionAttempt) { consentRequired = true; roomId = id; }
        return undefined;
      }
      throw cause;
    });
    if (!grant) return;
    if (destroyed || attempt !== connectionAttempt) return;
    const current: Room = new Room({
      adaptiveStream: true, dynacast: true,
      reconnectPolicy: sfuReconnectPolicy(() => rebuilding === current),
    });
    room = current;
    roomId = id;
    // A server stop can close the old signal before the permission event
    // arrives. Only the new authenticated listener grant confirms demotion.
    if (retry && canSpeak && grant.role === "listener") mutedFor = "speechRevoked";
    if (!retry && grant.role !== "listener") mutedFor = undefined;
    applyLease(grant);
    if (room !== current) return;
    lastPublicationNudge = undefined;
    const receiveNotice = (metadata: string | undefined) => {
      if (current !== room) return;
      const notice = recordingNotice(metadata);
      if (!notice) return;
      recordingRevision++;
      transcriptPoller?.restart();
      recordingInterrupted = notice === "interrupted";
      recordingStopped = notice === "stopped";
      recording = !recordingStopped;
    };
    // LiveKit resumes signaling before it considers rebuilding media. A
    // restarted origin needs a fresh authenticated lease at this first step.
    // A successful read can still hit the temporary bridge, so keep nudging
    // until the SDK confirms recovery, bounded to its 30-second retry window.
    const renewDuringRecovery = () => {
      if (room !== current || leaseNudge) return;
      const deadline = Date.now() + 30_000;
      leaseNudge = setInterval(() => {
        if (room !== current) return;
        if (Date.now() >= deadline) {
          clearInterval(leaseNudge);
          leaseNudge = undefined;
          scheduleLease(true);
          return;
        }
        void refreshLease();
      }, 3_000);
      void refreshLease();
    };
    current
      .on(RoomEvent.RoomMetadataChanged, receiveNotice)
      .on(RoomEvent.TrackPublished, () => reconcile(current))
      .on(RoomEvent.TrackUnpublished, () => reconcile(current))
      .on(RoomEvent.TrackMuted, () => reconcile(current))
      .on(RoomEvent.TrackUnmuted, () => reconcile(current))
      .on(RoomEvent.TrackSubscribed, () => reconcile(current))
      .on(RoomEvent.TrackUnsubscribed, () => reconcile(current))
      .on(RoomEvent.ParticipantConnected, () => reconcile(current))
      .on(RoomEvent.ParticipantDisconnected, () => reconcile(current))
      .on(RoomEvent.ActiveSpeakersChanged, () => reconcile(current))
      .on(RoomEvent.AudioPlaybackStatusChanged, () => { needsAudio = !current.canPlaybackAudio; })
      .on(RoomEvent.LocalTrackPublished, () => {
        if (room !== current || !canSpeak || !deadline.check()) silenceLocalAudio(current);
        else syncDevices(current);
      })
      .on(RoomEvent.LocalTrackUnpublished, () => { if (room === current) syncDevices(current); })
      .on(RoomEvent.ParticipantPermissionsChanged, (_previous, participant) => {
        if (room === current && participant === current.localParticipant && participant.permissions?.canPublish === false) {
          withdraw(current);
        }
      })
      .on(RoomEvent.ParticipantAttributesChanged, (changed, participant) => {
        if (room !== current || participant !== current.localParticipant) return;
        const notice = changed[MEETING_SFU_PUBLICATION_NOTICE];
        if (!notice || notice === lastPublicationNudge) return;
        lastPublicationNudge = notice;
        // A signal only nudges the existing authenticated credential read.
        // A stale notice can never change the local publishing role.
        if (renewing === current) queuedPublicationNudge = true;
        else void refreshLease();
      })
      .on(RoomEvent.SignalReconnecting, renewDuringRecovery)
      .on(RoomEvent.Reconnecting, () => {
        if (room !== current) return;
        status = "reconnecting";
        recordingPoller?.stop();
        transcriptPoller?.stop();
        renewDuringRecovery();
      })
      .on(RoomEvent.Reconnected, () => {
        if (room !== current) return;
        status = "connected";
        rebuilding = undefined;
        syncDevices(current);
        if (leaseNudge) { clearInterval(leaseNudge); leaseNudge = undefined; }
        reconcile(current);
        if (!recordingStopped) recordingPoller?.nudge();
        // 重连窗内转写订阅已被判停（reconnecting 期间 interval 归 null），
        // 不重启则定稿发言永远不再到达落库队列——会议纪要静默缺段。
        transcriptPoller?.restart();
      })
      .on(RoomEvent.Disconnected, (reason) => {
        if (room !== current || status === "idle") return;
        if (reason === DisconnectReason.PARTICIPANT_REMOVED) mutedFor = "speechRevoked";
        if (reason === DisconnectReason.ROOM_DELETED && recorder) void finishNote(id);
        disconnect();
        if (reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.PARTICIPANT_REMOVED
          || reason === DisconnectReason.DUPLICATE_IDENTITY) {
          error = copy.sessionDisconnected;
          return;
        }
        status = "reconnecting";
        // 发布重启窗口约十几秒：限幅退避自动重进，越过服务端恢复窗口；
        // 会议真结束（401）立即终态，其余错误重试到 90 秒上限再落回手动。
        void (async () => {
          const deadline = Date.now() + 90_000;
          let delay = 1_500;
          for (;;) {
            await new Promise((resolve) => { setTimeout(resolve, delay); });
            if (destroyed || room !== current && status !== "reconnecting") return;
            try {
              await enter(id, ++attempt, true);
              return;
            } catch (cause) {
              if (destroyed) return;
              // 终态错误（401/403/404）即停：会议结束只表现为 403 时同样不再重试。
              if (cause instanceof SfuRequestError && (cause.status === 401 || cause.status === 403 || cause.status === 404)) {
                disconnect();
                error = copy.sessionDisconnected;
                return;
              }
              if (Date.now() >= deadline) {
                disconnect();
                error = $meetingCatalog.language === "zh" && cause instanceof SfuRequestError ? cause.message : copy.connectionLost;
                return;
              }
              delay = Math.min(delay * 2, 12_000);
            }
          }
        })();
      });
    const ice = grant.ice ? undefined : await fetchMeetingIce().catch(() => undefined);
    if (room !== current) return;
    const iceServers = grant.ice?.iceServers ?? (ice ? [...ice.direct, ...ice.relay] : []);
    rtcConfig = iceServers.length ? { iceServers } : {};
    try {
      await current.connect(grant.url, grant.token, {
        autoSubscribe: false, rtcConfig,
      });
    } catch {
      if (room === current) disconnect();
      throw new Error(copy.mediaConnectionFailed);
    }
    if (room !== current) return;
    status = "connected";
    receiveNotice(current.metadata);
    reconcile(current);
    scheduleLease();
    persistenceAlerted = false;
    if (!noteWatchdog) noteWatchdog = setInterval(() => { noteWatchdogTick(id); }, 10_000);
    startTranscriptPoller(current, id);
    if (!recordingStopped) {
      recordingPoller = createAdaptivePoller({
        // 变更由 LiveKit RoomMetadataChanged 通知，低频快照兜底漏报。
        getIntervalMs: () => status === "connected" && !recordingStopped ? 60_000 : null,
        refresh: async () => {
          const revision = recordingRevision;
          const state = await meetingSfuApi.recording(id);
          if (room === current && revision === recordingRevision) applyRecording(state);
        },
      });
      recordingPoller.restart();
    }
    if (role === "host") {
      void meetingSfuApi.availability().then((info) => {
        if (room === current) transcriptionAvailable = info.transcription === true;
      }).catch(() => undefined);
      if (!rosterManaged) void refreshAttendees();
      void loadMemberRows(getSurreal()).then((rows) => {
        if (room === current) contacts = rows.flatMap(({ subject, ...member }) => subject ? [{ ...member, subject }] : []);
      }).catch(() => undefined);
    }
  }

  function applyRecording(state: MeetingRecordingState) {
    recording = state.recording;
    recordingInterrupted = state.interrupted === true;
    if (state.transcribing !== undefined) transcribing = state.transcribing;
    recordingStopped = state.stopped === true;
    consentRequired = state.consentRequired;
  }

  async function changeRecording(active: boolean) {
    const current = room;
    const state = await (active ? meetingSfuApi.startRecording(roomId) : meetingSfuApi.stopRecording(roomId));
    if (room === current) {
      recordingRevision++;
      applyRecording(state);
      recordingPoller?.restart();
    }
  }

  function disconnect() {
    clearTimeout(offlineTimer);
    offlineTimer = undefined;
    rebuilding = undefined;
    attempt++;
    deadline.clear();
    renewing = undefined;
    renewalFailed = false;
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (leaseNudge) clearInterval(leaseNudge);
    leaseNudge = undefined;
    recordingPoller?.destroy();
    recordingPoller = undefined;
    transcriptPoller?.destroy();
    transcriptPoller = undefined;
    if (noteWatchdog) clearInterval(noteWatchdog);
    noteWatchdog = undefined;
    stopTranscriber();
    transcribing = false;
    transcriptStarting = false;
    // 主持人离开但未结束会议：写完已收到的发言，回来续记时沿用同一份记录。
    if (recorder) {
      const released = recorder;
      recorder = undefined;
      void released.flush().finally(() => releaseRecorder(released));
    }
    noting = false;
    const current = room;
    publicationNotice = undefined;
    publicationPromptEpoch = undefined;
    publicationNeedsReconnect = false;
    publicationRevision++;
    queuedPublicationNudge = false;
    lastPublicationNudge = undefined;
    attendeeReadRevision++;
    room = undefined;
    status = "idle";
    tracks = [];
    attendees = [];
    mic = camera = screen = false;
    return current?.disconnect(true).catch(() => undefined);
  }

  onDestroy(() => {
    destroyed = true;
    disconnect();
    if (releasedRetry) clearTimeout(releasedRetry);
    releasedRetry = undefined;
    leaveGuard.dispose();
  });

  async function run(action: () => Promise<unknown>, publicationStopIdentity?: string) {
    if (busy) return;
    error = "";
    feedback = "";
    publicationNotice = undefined;
    const actionRoom = room;
    const actionRoomId = roomId;
    busy = true;
    try { await action(); } catch (cause) {
      if (!destroyed && (!publicationStopIdentity || (room === actionRoom && roomId === actionRoomId))) {
        if (publicationStopIdentity && cause instanceof SfuRequestError && cause.code === "meeting-sfu-publication-stop-confirmed") {
          // 原请求 HTTP 503，并非成功；独立上游移除已确认停止的结果可以准确显示。
          publicationNotice = { identity: publicationStopIdentity, state: "confirmed" };
        } else if (publicationStopIdentity && cause instanceof SfuRequestError && cause.code === "meeting-sfu-publication-stop-unconfirmed") {
          const confirmed = attendees.some((person) => person.id === publicationStopIdentity && person.publicationStop === "confirmed");
          publicationNotice = { identity: publicationStopIdentity, state: confirmed ? "confirmed" : "pending" };
        } else if (cause instanceof SfuRequestError && cause.code === "meeting-sfu-publication-changed") {
          error = copy.publicationChanged;
        } else if (cause instanceof SfuRequestError && cause.code === "meeting-sfu-publication-not-stopped") {
          error = copy.publicationNotStopped;
        } else {
          error = cause instanceof Error && ($meetingCatalog.language === "zh" || !(cause instanceof SfuRequestError)) ? cause.message : copy.actionFailed;
        }
      }
    } finally { busy = false; }
  }

  async function refreshAttendees() {
    const current = room;
    const readRevision = ++attendeeReadRevision;
    const list = await meetingSfuApi.list(roomId).catch(() => undefined);
    if (list && room === current && role === "host" && readRevision === attendeeReadRevision) {
      attendees = list;
      if (publicationNotice && list.some((person) => person.id === publicationNotice?.identity && person.role === "speaker")) {
        publicationNotice = undefined;
      }
      // 使用现有名单刷新，不新增轮询。只有同一身份的实际确认才能收回此前未确认提示。
      if (publicationNotice?.state === "pending" && list.some((person) => person.id === publicationNotice?.identity && person.publicationStop === "confirmed")) {
        publicationNotice = { ...publicationNotice, state: "confirmed" };
      }
      recorder?.participants(noteParticipants());
      return list;
    }
  }

  function syncDevices(current: Room) {
    mic = current.localParticipant.isMicrophoneEnabled;
    camera = current.localParticipant.isCameraEnabled;
    screen = current.localParticipant.isScreenShareEnabled;
  }

  function publicationRoom(expected: number, id: string, prior: Room): Room | undefined {
    return !destroyed && status === "connected" && role === "speaker" && publicationPromptEpoch === expected &&
      roomId === id && room !== prior ? room : undefined;
  }

  function device(kind: "mic" | "camera" | "screen") {
    return run(async () => {
      let current = room;
      if (kind === "mic" && current && publicationNeedsReconnect && publicationPromptEpoch !== undefined) {
        const expected = publicationPromptEpoch;
        const id = roomId;
        const prior = current;
        // Only this explicit microphone click reconnects the listener with a
        // fresh speaker grant. The newly entered Room has no old local tracks.
        const closing = disconnect();
        const closingAttempt = attempt;
        await closing;
        if (destroyed || attempt !== closingAttempt) return;
        await enter(id);
        current = publicationRoom(expected, id, prior);
        if (!current) return;
      }
      if (!current || !deadline.check() || (kind === "screen" ? role === "listener" : !canSpeak)) return;
      const local = current.localParticipant;
      const revision = publicationRevision;
      try {
        if (kind === "mic") await local.setMicrophoneEnabled(!mic);
        if (kind === "camera") await local.setCameraEnabled(!camera);
        if (kind === "screen") await local.setScreenShareEnabled(!screen, role === "cohost" ? { audio: false } : undefined);
      } catch (failure) {
        throw new Error(deviceErrorText(failure, kind === "mic" ? copy.microphone : kind === "camera" ? copy.camera : copy.screenSharing, feedbackCopy.deviceDetail));
      } finally {
        if (room !== current || revision !== publicationRevision || !deadline.check()) silenceLocalAudio(current);
        else {
          if (kind === "mic" && local.isMicrophoneEnabled) mutedFor = undefined;
          syncDevices(current);
          syncTranscriber(current);
        }
      }
    });
  }

  async function toggleAudio() {
    audioOnly = !audioOnly;
    const current = room;
    if (!current) return;
    reconcile(current);
    if (audioOnly) {
      await Promise.allSettled([
        current.localParticipant.setCameraEnabled(false),
        current.localParticipant.setScreenShareEnabled(false),
      ]);
      if (room === current) syncDevices(current);
    }
  }

  async function copyInvite() {
    const url = new URL(location.href);
    url.searchParams.set("sfu", roomId);
    await navigator.clipboard.writeText(url.toString());
    feedback = copy.linkCopied;
  }
</script>

<svelte:document onvisibilitychange={() => deadline.check()} />
<svelte:window onoffline={offline} ononline={online} onpagehide={disconnect} />

<div class="ui-native private-meeting" data-testid="private-meeting" data-refresh-busy={refreshBusyAttribute(refreshBusy)}>
  <header>
    <h2>{rosterManaged ? copy.hostConsole : copy.privateMeeting}</h2>
    <button onclick={() => { disconnect(); onback(); }}>{rosterManaged ? copy.closeHostConsole : copy.backToTeamMeeting}</button>
  </header>
  {#if status === "idle"}
    {#if consentRequired && consentRoom !== roomId}
      <RecordingDisclosure formal={rosterManaged} ordinaryLabel={copy.dailyRecordingDisclosure} formalLabel={copy.recordingDisclosure}
        acknowledgement={copy.recordingConsent} onack={() => { consentRoom = roomId; void run(() => enter(roomId)); }} />
    {:else}
    {#if rosterManaged}
      <button class="primary" disabled={busy} onclick={() => void run(() => enter(initialRoom))}>{copy.connectHost}</button>
    {:else}
    <p>{copy.privateMediaIntro}</p>
    {#if maxSeats > 0}
      <form onsubmit={(event) => { event.preventDefault(); void run(async () => {
        const created = await meetingSfuApi.create(seats);
        inputId = created.id;
        await enter(created.id);
      }); }}>
        <label>{copy.expectedParticipants} <input type="number" min="1" max={maxSeats} required bind:value={seats} /></label>
        <button class="primary" disabled={busy}>{copy.createPrivateMeeting}</button>
      </form>
    {/if}
    <form onsubmit={(event) => { event.preventDefault(); void run(() => enter(inputId.trim())); }}>
      <label>{copy.meetingId} <input required bind:value={inputId} autocomplete="off" /></label>
      <button class="primary" disabled={busy}>{copy.joinPrivateMeeting}</button>
    </form>
    {/if}
    {/if}
  {:else}
    <RecordingIndicator active={recording} interrupted={recordingInterrupted} activeLabel={copy.recording} interruptedLabel={copy.recordingInterrupted} />
    {#if transcribing}<p class="transcribing" role="status">{copy.transcribing}</p>{/if}
    <p aria-live="polite">{status === "reconnecting" ? copy.reconnecting : copy.connected}{role === "listener" ? copy.listenOnlySuffix : role === "cohost" ? copy.cohostSuffix : ""}</p>
    {#if publicationPromptEpoch !== undefined && !mic}
      <p role="status">{copy.publicationAllowed}</p>
    {/if}
    <div class="media">
      {#each tracks as track (track)}
        {#if track.kind === Track.Kind.Video}
          <video use:attach={track} autoplay playsinline aria-label={copy.meetingVideo}></video>
        {:else}
          <audio use:attach={track} autoplay></audio>
        {/if}
      {/each}
    </div>
    <div class="controls">
      {#if role === "host" && !rosterManaged}
        {#if recording}
          <button disabled={busy} onclick={() => {
            if (window.confirm(copy.confirmStopRecording)) void run(() => changeRecording(false));
          }}>{copy.stopRecording}</button>
        {:else if recordingStopped}
          <span>{copy.recordingStopped}</span>
        {:else if !rosterManaged}
          <button disabled={busy} onclick={() => {
            if (window.confirm(copy.confirmStartRecording)) {
              void run(() => changeRecording(true));
            }
          }}>{copy.startRecording}</button>
        {/if}
      {/if}
      {#if role === "host" && transcriptionAvailable}
        {#if transcribing}
          <button aria-pressed="true" disabled={busy} onclick={() => void run(() => changeTranscription(false))}>{copy.stopTranscription}</button>
        {:else}
          <button disabled={busy} onclick={() => {
            if (window.confirm(copy.confirmStartTranscription)) {
              void run(() => changeTranscription(true));
            }
          }}>{copy.startTranscription}</button>
        {/if}
      {/if}
      {#if needsAudio}
        <button onclick={() => void run(() => room?.startAudio() ?? Promise.resolve())}>{copy.enableSound}</button>
      {/if}
      <button aria-pressed={audioOnly} onclick={() => void run(toggleAudio)}>{audioOnly ? copy.resumeVideo : copy.audioOnly}</button>
      {#if publicationNeedsReconnect}
        <button disabled={busy || status !== "connected"} onclick={() => device("mic")}>{copy.unmuteMic}</button>
      {:else if canSpeak}
        <button disabled={busy} onclick={() => device("mic")}>{mic ? copy.muteMic : copy.unmuteMic}</button>
        <button disabled={busy || audioOnly} onclick={() => device("camera")}>{camera ? copy.turnCameraOff : copy.turnCameraOn}</button>
      {/if}
      {#if role !== "listener" && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function"}
        <button disabled={busy || audioOnly} onclick={() => device("screen")}>{screen ? copy.stopSharing : copy.shareScreen}</button>
      {/if}
      <button class="danger" onclick={disconnect}>{copy.leave}</button>
      {#if role === "host" && !rosterManaged}
        <button disabled={busy} onclick={() => void run(async () => {
          await finishNote(roomId);
          await meetingSfuApi.end(roomId);
          disconnect();
        })}>{copy.endMeeting}</button>
      {/if}
    </div>
    {#if mediaRecovered}
      <p role="status">{copy.mediaRecovered}</p>
    {/if}
    {#if transcribing || transcriptStarting || segments.length}
      <section class="transcript" aria-labelledby="transcript-title">
        <header>
          <h3 id="transcript-title">{copy.liveTranscript}</h3>
          <span class="hint">{copy.aiDisclaimer}</span>
          {#if segments.length}<button type="button" onclick={downloadTranscript}>{copy.downloadTranscript}</button>{/if}
        </header>
        {#if transcriptError && role === "host"}
          <p class="transcript-error" role="alert">{transcriptError === "captureFailed" ? copy.captureFailed : feedbackCopy.transcript[transcriptError]}</p>
          {#if transcribing && (transcriptError === "allowanceOccupied" || transcriptError === "admissionUnavailable")}
            <button type="button" onclick={() => { if (room && transcribing && !transcriptStarting) startTranscriber(room, roomId); }}>
              {feedbackCopy.transcript.retryTranscription}
            </button>
          {/if}
        {/if}
        {#if noteStatus && role === "host"}<p class="transcript-error" role="alert">{noteStatus === "saveDetailsFailed" ? copy.saveDetailsFailed : feedbackCopy.transcript[noteStatus]}</p>{/if}
        {#if noting && role === "host"}
          <details class="note-meta">
            <summary>{copy.transcriptMetadata}</summary>
            <label>{copy.meetingName} <input maxlength="200" bind:value={noteTitle} onchange={() => void saveNoteMeta()} /></label>
            <label>{copy.context}
              <textarea rows="3" maxlength="4000" bind:value={noteContext} onchange={() => void saveNoteMeta()}
                placeholder={copy.contextExample}></textarea>
            </label>
          </details>
        {/if}
        {#if transcriptStarting}
          <p class="transcript-starting" role="status">{copy.transcriptStarting}</p>
        {/if}
        {#if segments.length || liveLines.length}
          <ol bind:this={transcriptList} aria-live="polite">
            {#each segments as segment (segment.seq)}
              <li>
                <div class="meta"><strong>{segment.speaker}</strong><time datetime={new Date(segment.at).toISOString()}>{new Date(segment.at).toLocaleTimeString(localeTag($meetingCatalog.language), { hour12: false, timeZoneName: "short" })}</time></div>
                <p>{segment.text}</p>
              </li>
            {/each}
            {#each liveLines as line (line.speaker + line.at)}
              <li class="live" aria-live="off">
                <div class="meta"><strong>{line.speaker}</strong><span>{copy.speaking}</span></div>
                <p>{line.text}</p>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="empty">{copy.waitingForSpeech}</p>
        {/if}
      </section>
    {/if}
    {#if role === "host" && rosterManaged}
      <form onsubmit={(event) => { event.preventDefault(); void run(async () => {
        await meetingSfuApi.invite(roomId, inviteSubject, "cohost");
        feedback = copy.cohostGranted;
      }); }}>
        <label>{copy.cohost} <select required bind:value={inviteSubject}>
          <option value="">{copy.chooseWorkspaceMember}</option>
          {#each contacts as contact (contact.subject)}
            <option value={contact.subject}>{contact.display_name || contact.email}</option>
          {/each}
        </select></label>
        <button disabled={busy}>{copy.assignCohost}</button>
        <button type="button" onclick={() => void run(copyInvite)}>{copy.copyCohostLink}</button>
        <span>{copy.meetingIdPrefix}{roomId}</span>
      </form>
    {:else if role === "host"}
      <form onsubmit={(event) => { event.preventDefault(); void run(async () => {
        await meetingSfuApi.invite(roomId, inviteSubject, inviteRole);
        await refreshAttendees();
      }); }}>
        <label>{copy.member} <select required bind:value={inviteSubject}>
          <option value="">{copy.chooseWorkspaceMember}</option>
          {#each contacts as contact (contact.subject)}
            <option value={contact.subject}>{contact.display_name || contact.email}</option>
          {/each}
        </select></label>
        <label>{copy.permissions} <select bind:value={inviteRole}><option value="listener">{copy.listenOnly}</option><option value="speaker">{copy.speak}</option></select></label>
        <button disabled={busy}>{copy.addInvite}</button>
        <button type="button" onclick={() => void run(copyInvite)}>{copy.copyMeetingLink}</button>
        <span>{copy.meetingIdPrefix}{roomId}</span>
      </form>
      <ul>
        {#each attendees.filter((person) => person.role !== "host") as person (person.id)}
          <li>
            {contacts.find((contact) => contact.subject === person.memberSubject)?.display_name
              || contacts.find((contact) => contact.subject === person.memberSubject)?.email
              || person.name}
            · {person.revoked ? copy.removed : person.role === "speaker" ? copy.speak : copy.listenOnly}
            {#if !person.revoked}
              {#if person.role === "speaker" || person.publicationStop === "pending" || person.publicationStop === "unpersisted"}
                <button disabled={busy} onclick={() => void run(async () => {
                  const current = room;
                  const id = roomId;
                  attendeeReadRevision++;
                  try {
                    await meetingSfuApi.stopPublishing(id, person.id, person.publicationEpoch ?? 0);
                    if (room === current && roomId === id) publicationNotice = { identity: person.id, state: "confirmed" };
                  } finally {
                    if (room === current && roomId === id) await refreshAttendees();
                  }
                }, person.id)}>{copy.stopPublishing}</button>
              {:else if person.role === "listener" && person.publicationStop === "confirmed"}
                <button disabled={busy} onclick={() => void run(async () => {
                  const current = room;
                  const id = roomId;
                  // The keyed row is reactive: retain the clicked identity and
                  // revision before the authoritative list replaces its value.
                  const targetIdentity = person.id;
                  const expectedEpoch = person.publicationEpoch ?? 0;
                  attendeeReadRevision++;
                  try {
                    await meetingSfuApi.allowPublishing(id, targetIdentity, expectedEpoch);
                  } catch (cause) {
                    if (room === current && roomId === id) await refreshAttendees();
                    throw cause;
                  }
                  if (room === current && roomId === id) {
                    const confirmed = await refreshAttendees();
                    if (room === current && roomId === id && role === "host" && confirmed?.some((p) => p.id === targetIdentity &&
                      p.role === "speaker" && p.publicationEpoch === expectedEpoch + 1)) feedback = copy.allowPublishingConfirmed;
                  }
                }, person.id)}>{copy.allowPublishing}</button>
              {/if}
              {#if person.publicationStop === "pending" && publicationNotice?.identity !== person.id}
                <span>{copy.stopPublishingUnconfirmed}</span>
              {:else if person.publicationStop === "confirmed" && publicationNotice?.identity !== person.id}
                <span>{copy.stopPublishingConfirmed}</span>
              {:else if person.publicationStop === "unpersisted"}
                <span>{copy.actionFailed}</span>
              {/if}
              <button disabled={busy} onclick={() => void run(async () => {
                await meetingSfuApi.kick(roomId, person.id); await refreshAttendees();
              })}>{copy.removeAndBlock}</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
  {#if mutedFor}<p role="status">{copy[mutedFor]}</p>{/if}
  {#if error}
    <p role="alert">{error}</p>
    {#if !rosterManaged && status === "idle"}
      <p>{copy.continueInTeamMeeting}</p>
    {/if}
  {/if}
  {#if feedback}<p role="status">{feedback}</p>{/if}
  {#if publicationNotice?.state === "pending"}
    <p role="alert">{copy.stopPublishingUnconfirmed}</p>
  {:else if publicationNotice?.state === "confirmed"}
    <p role="status">{copy.stopPublishingConfirmed}</p>
  {/if}
</div>

<style>
  .private-meeting { display: grid; gap: 1rem; padding: 1.25rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); box-shadow: var(--shadow-xs); }
  .private-meeting > :global(*) { min-width: 0; }
  header, form, .controls { display: flex; align-items: center; flex-wrap: wrap; gap: 0.6rem; }
  header { justify-content: space-between; padding-bottom: 0.75rem; border-bottom: 1px solid var(--border); }
  label { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 0.5rem; }
  video { width: 100%; max-height: 65vh; border-radius: var(--radius-card); background: var(--ink); }
  ul { margin: 0; padding-left: 1.1rem; }
  .transcribing { display: flex; width: fit-content; margin: 0; padding: 0.35rem 0.8rem; border-radius: var(--radius-pill); background: var(--seed-soft); color: var(--text-1); font-size: var(--fs-sm); font-weight: 600; }
  .transcript { display: grid; gap: 0.6rem; padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface); }
  .transcript header { padding-bottom: 0.5rem; justify-content: flex-start; }
  .transcript h3 { margin: 0; font-size: var(--fs-lg); }
  .transcript .hint { color: var(--text-3); font-size: var(--fs-xs); margin-right: auto; }
  .transcript ol { display: grid; gap: 0.7rem; max-height: 22rem; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
  .transcript li { margin: 0; color: var(--text-1); }
  .transcript .meta { display: flex; align-items: baseline; gap: 0.5rem; font-size: var(--fs-sm); }
  .transcript time { color: var(--text-3); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
  .transcript li p { margin: 0.15rem 0 0; font-size: var(--fs-md); line-height: 1.6; }
  .transcript .empty, .transcript-error { margin: 0; color: var(--text-3); font-size: var(--fs-sm); }
  .transcript-starting { margin: 0; padding: 0.35rem 0.8rem; width: fit-content; border-radius: var(--radius-pill); background: var(--seed-soft); color: var(--text-1); font-size: var(--fs-sm); font-weight: 600; }
  .transcript-error { color: var(--error); }
  .transcript li.live p { color: var(--text-2); }
  .transcript li.live .meta span { color: var(--text-3); font-size: var(--fs-xs, 12px); }
  .note-meta { display: grid; gap: 0.5rem; font-size: var(--fs-sm); color: var(--text-2); }
  .note-meta summary { cursor: pointer; }
  .note-meta label { display: grid; gap: 0.3rem; }
  .note-meta input, .note-meta textarea { width: 100%; font: inherit; }
  li { margin-block: 0.4rem; color: var(--text-2); }
</style>
