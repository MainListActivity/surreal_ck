<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    DisconnectReason, Room, RoomEvent, Track, type RemoteTrack, type RemoteTrackPublication,
  } from "livekit-client";
  import type { MeetingSfuCredentials, MeetingSfuParticipant, MeetingSfuRole } from "@surreal-ck/shared";
  import { loadMemberRows } from "../../lib/members-data";
  import { getSurreal } from "../../lib/surreal";
  import { createAdaptivePoller, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { fetchMeetingIce } from "../../lib/meeting/ice";
  import {
    meetingSfuApi, selectedMeetingSubscriptions, SfuRequestError, type MeetingRecordingState, type MeetingTranscriptSegment,
    type MeetingTranscriptLive, transcriptStreamUrl,
  } from "../../lib/meeting/sfu";
  import { MeetingTranscriber } from "../../lib/meeting/meeting-transcriber";
  import { deviceErrorText } from "../../lib/meeting/local-media";
  import { TranscriptSocket } from "../../lib/meeting/transcript-socket";
  import { transcriptToText } from "../../lib/meeting/transcript-text";
  import { MeetingNoteRecorder } from "../../lib/meeting/meeting-note-recorder";
  import {
    defaultNoteTitle, openMeetingNote, requestMinutes, saveUtterances, updateMeetingNote, MEETING_TIME_ZONE, type MeetingNoteParticipant,
  } from "../../lib/meeting/meeting-notes";

  let { initialRoom, initialSeats, maxSeats, onback, rosterManaged = false, meetingTitle = "" }: {
    initialRoom: string; initialSeats: number; maxSeats: number; onback: () => void; rosterManaged?: boolean;
    /** 名册会议标题，作为会议记录的默认名称。 */
    meetingTitle?: string;
  } = $props();
  let inputId = $state("");
  let seats = $state(10);
  let roomId = $state("");
  let consentRoom = $state("");
  let recording = $state(false);
  let recordingStopped = $state(false);
  let consentRequired = $state(false);
  let role = $state<MeetingSfuRole>("listener");
  const canSpeak = $derived(role === "host" || role === "speaker");
  let status = $state<"idle" | "connected" | "reconnecting">("idle");
  let busy = $state(false);
  let error = $state("");
  let feedback = $state("");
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
  let transcriptError = $state("");
  let transcriptList = $state<HTMLOListElement>();
  let transcriber: MeetingTranscriber | undefined;
  let transcriptSocket: TranscriptSocket | undefined;
  let transcriptPoller: AdaptivePoller | undefined;
  let transcriptSeq = 0;
  // 会议记录：主持人端把定稿发言写入工作区数据库，结束时请求生成 AI 纪要。
  let recorder: MeetingNoteRecorder | undefined;
  let noting = $state(false);
  let noteStatus = $state("");
  let noteTitle = $state("");
  let noteContext = $state("");

  let room: Room | undefined;
  let destroyed = false;
  let leaseUntil = 0;
  let renewing = false;
  let attempt = 0;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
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
      transcriptError = "浏览器无法采集会议音频，实时转写已暂停。";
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
    transcriptPoller = createAdaptivePoller({
      getIntervalMs: () => status !== "connected" ? null : transcribing ? 1_000 : 15_000,
      refresh: async () => {
        const state = await meetingSfuApi.transcript(id, transcriptSeq);
        if (room !== current) return;
        transcribing = state.transcribing;
        addSegments(state.segments);
        if (recorder?.pending) void recorder.flush();
        liveLines = transcribing ? state.live ?? [] : [];
        if (!transcribing && transcriber) stopTranscriber();
        // 主持人重连或刷新后，服务端仍在转写则自动恢复本地采集。
        if (transcribing && !transcriber && role === "host") startTranscriber(current, id);
      },
    });
    transcriptPoller.restart();
  }

  function noteParticipants(): MeetingNoteParticipant[] {
    return attendees.filter((person) => !person.revoked).map((person) => ({ id: person.id, name: person.name, role: person.role }));
  }

  /** 主持人开启（或恢复）转写时为本场会议建档。 */
  function ensureRecorder(id: string) {
    if (role !== "host" || recorder) return;
    const conn = getSurreal();
    const kind = rosterManaged ? "roster" : "private";
    noteTitle ||= meetingTitle.trim() || defaultNoteTitle(kind, new Date());
    recorder = new MeetingNoteRecorder({
      room: id, kind, title: noteTitle,
      onstatus: (message) => { noteStatus = message; },
      store: {
        open: (input) => openMeetingNote(conn, input),
        save: (room, list) => saveUtterances(conn, room, list),
        update: (room, patch) => updateMeetingNote(conn, room, patch),
        minutes: requestMinutes,
      },
    });
    recorder.participants(noteParticipants());
    recorder.start();
    noting = true;
  }

  async function saveNoteMeta() {
    const current = recorder;
    if (!current || !roomId) return;
    await current.flush();
    await updateMeetingNote(getSurreal(), roomId, { title: noteTitle.trim() || defaultNoteTitle(rosterManaged ? "roster" : "private", new Date()), context: noteContext })
      .then(() => { noteStatus = ""; }, () => { noteStatus = "会议名称或背景未能保存，请稍后再改一次。"; });
  }

  /** 停止转写或结束会议：取回最后的定稿、写完记录并请求生成纪要。 */
  async function finishNote(id: string) {
    const current = recorder;
    if (!current) return;
    recorder = undefined;
    noting = false;
    // 还有人「正在说」时，最后一句的定稿通常在几秒内到达，稍等再取。
    if (liveLines.length) await new Promise((resolve) => setTimeout(resolve, 4_000));
    const last = await meetingSfuApi.transcript(id, transcriptSeq).catch(() => undefined);
    if (last) current.add(last.segments);
    const result = await current.finish();
    if (result === "requested") feedback = "会议纪要正在生成，稍后可在「会议记录」中查看。";
    else if (result === "failed") error = "部分文字记录未能保存或纪要请求失败，可稍后在「会议记录」中重新生成。";
  }

  function startTranscriber(current: Room, id: string) {
    stopTranscriber();
    transcriptError = "";
    ensureRecorder(id);
    const socket = new TranscriptSocket({
      ticket: async () => (await meetingSfuApi.transcriptTicket(id)).ticket,
      url: transcriptStreamUrl,
      speakers: () => transcriber?.speakers() ?? [],
      onerror: (message) => { if (room === current) transcriptError = message; },
      onrecover: () => { if (room === current && transcriptError.startsWith("实时转写服务暂不可用")) transcriptError = ""; },
      fatal: (cause) => cause instanceof SfuRequestError && [401, 403, 409, 503].includes(cause.status),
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
    const state = await (active ? meetingSfuApi.startTranscription(id) : meetingSfuApi.stopTranscription(id));
    if (room !== current) return;
    transcribing = state.transcribing === true;
    if (transcribing) startTranscriber(current, id);
    else stopTranscriber();
    transcriptPoller?.restart();
  }

  function downloadTranscript() {
    const blob = new Blob([transcriptToText(segments)], { type: "text/plain;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `会议转写-${new Date().toISOString().slice(0, 10)}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
  }

  function attach(element: HTMLMediaElement, track: RemoteTrack) {
    track.attach(element);
    return { destroy: () => track.detach(element) };
  }

  function applyLease(grant: MeetingSfuCredentials) {
    role = grant.role;
    leaseUntil = grant.leaseExpiresAt;
  }

  async function refreshLease() {
    const current = room;
    if (!current || renewing) return;
    renewing = true;
    try {
      const grant = await meetingSfuApi.credentials(roomId, recording && consentRoom === roomId);
      if (current !== room) return;
      applyLease(grant);
      if (role === "host" && !rosterManaged) await refreshAttendees();
    } catch (cause) {
      if (current !== room) return;
      if ((cause instanceof SfuRequestError && (cause.status === 401 || cause.status === 403)) || Date.now() >= leaseUntil) {
        error = "会议已结束、会话已失效或你已被移出";
        disconnect();
      }
    } finally {
      renewing = false;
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
    const grant = await meetingSfuApi.credentials(id, consentRequired);
    if (destroyed || attempt !== connectionAttempt) return;
    const current = new Room({ adaptiveStream: true, dynacast: true });
    room = current;
    roomId = id;
    applyLease(grant);
    current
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
      .on(RoomEvent.LocalTrackUnpublished, () => syncDevices(current))
      .on(RoomEvent.ParticipantPermissionsChanged, (_previous, participant) => {
        if (participant === current.localParticipant && participant.permissions?.canPublish === false) {
          role = "listener";
          syncDevices(current);
        }
      })
      .on(RoomEvent.Reconnecting, () => { status = "reconnecting"; recordingPoller?.stop(); })
      .on(RoomEvent.Reconnected, () => {
        status = "connected";
        reconcile(current);
        if (!recordingStopped) recordingPoller?.nudge();
      })
      .on(RoomEvent.Disconnected, (reason) => {
        if (room !== current || status === "idle") return;
        if (reason === DisconnectReason.ROOM_DELETED && recorder) void finishNote(id);
        disconnect();
        if (reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.PARTICIPANT_REMOVED
          || reason === DisconnectReason.DUPLICATE_IDENTITY) {
          error = "会议已结束、你已被移出，或已在另一设备入会。";
          return;
        }
        if (retry) {
          error = "连接已断开。若会议仍开放，可重新加入。";
          return;
        }
        status = "reconnecting";
        void enter(id, ++attempt, true).catch((cause: unknown) => {
          if (!destroyed) {
            disconnect();
            error = cause instanceof SfuRequestError ? cause.message : "连接已断开。若会议仍开放，可重新加入。";
          }
        });
      });
    const ice = await fetchMeetingIce().catch(() => undefined);
    if (room !== current) return;
    const iceServers = ice ? [...ice.direct, ...ice.relay] : [];
    try {
      await current.connect(grant.url, grant.token, {
        autoSubscribe: false, ...(iceServers.length ? { rtcConfig: { iceServers } } : {}),
      });
    } catch {
      if (room === current) disconnect();
      throw new Error("无法连接公司私有媒体服务，请检查网络后重试");
    }
    if (room !== current) return;
    status = "connected";
    reconcile(current);
    refreshTimer = setInterval(() => { void refreshLease(); }, 30_000);
    startTranscriptPoller(current, id);
    if (!rosterManaged && !state.consentRequired && !recordingStopped) {
      recordingPoller = createAdaptivePoller({
        getIntervalMs: () => status === "connected" && !recordingStopped ? 15_000 : null,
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
    attempt++;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = undefined;
    recordingPoller?.destroy();
    recordingPoller = undefined;
    transcriptPoller?.destroy();
    transcriptPoller = undefined;
    stopTranscriber();
    transcribing = false;
    // 主持人离开但未结束会议：写完已收到的发言，回来续记时沿用同一份记录。
    if (recorder) void recorder.flush();
    recorder = undefined;
    noting = false;
    const current = room;
    room = undefined;
    status = "idle";
    tracks = [];
    attendees = [];
    mic = camera = screen = false;
    void current?.disconnect(true).catch(() => undefined);
  }

  onDestroy(() => { destroyed = true; disconnect(); });

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    error = "";
    feedback = "";
    busy = true;
    try { await action(); } catch (cause) {
      if (!destroyed) error = cause instanceof Error ? cause.message : "私有会议操作失败";
    } finally { busy = false; }
  }

  async function refreshAttendees() {
    const current = room;
    const list = await meetingSfuApi.list(roomId).catch(() => undefined);
    if (list && room === current) {
      attendees = list;
      recorder?.participants(noteParticipants());
    }
  }

  function syncDevices(current: Room) {
    mic = current.localParticipant.isMicrophoneEnabled;
    camera = current.localParticipant.isCameraEnabled;
    screen = current.localParticipant.isScreenShareEnabled;
  }

  function device(kind: "mic" | "camera" | "screen") {
    return run(async () => {
      const current = room;
      if (!current || (kind === "screen" ? role === "listener" : !canSpeak)) return;
      const local = current.localParticipant;
      try {
        if (kind === "mic") await local.setMicrophoneEnabled(!mic);
        if (kind === "camera") await local.setCameraEnabled(!camera);
        if (kind === "screen") await local.setScreenShareEnabled(!screen, role === "cohost" ? { audio: false } : undefined);
      } catch (failure) {
        throw new Error(deviceErrorText(failure, kind === "mic" ? "麦克风" : kind === "camera" ? "摄像头" : "屏幕共享"));
      } finally {
        if (room === current) {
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
    feedback = "参会链接已复制，请仅分享给已获邀请的成员";
  }
</script>

<svelte:window ononline={() => void refreshLease()} onpagehide={disconnect} />

<div class="ui-native private-meeting" data-testid="private-meeting">
  <header>
    <h2>{rosterManaged ? "名册会议主持席" : "私有大会"}</h2>
    <button onclick={() => { disconnect(); onback(); }}>{rosterManaged ? "关闭主持席" : "返回团队内部会议"}</button>
  </header>
  {#if status === "idle"}
    {#if consentRequired && consentRoom !== roomId}
      <p>本会议将录制音视频，并保留身份核验、入场、发言和表决记录，用于会议存证。</p>
      <label><input type="checkbox" onchange={(event) => {
        if (event.currentTarget.checked) {
          consentRoom = roomId;
          void run(() => enter(roomId));
        }
      }} /> 我已知情并确认进入录制会议</label>
    {:else}
    {#if rosterManaged}
      <button class="primary" disabled={busy} onclick={() => void run(() => enter(initialRoom))}>连接主持席</button>
    {:else}
    <p>媒体由公司私有节点转发，仅获邀请的工作区成员可进入。默认关闭录制。</p>
    {#if maxSeats > 0}
      <form onsubmit={(event) => { event.preventDefault(); void run(async () => {
        const created = await meetingSfuApi.create(seats);
        inputId = created.id;
        await enter(created.id);
      }); }}>
        <label>预计参会人数 <input type="number" min="1" max={maxSeats} required bind:value={seats} /></label>
        <button class="primary" disabled={busy}>创建私有大会</button>
      </form>
    {/if}
    <form onsubmit={(event) => { event.preventDefault(); void run(() => enter(inputId.trim())); }}>
      <label>大会编号 <input required bind:value={inputId} autocomplete="off" /></label>
      <button class="primary" disabled={busy}>加入大会</button>
    </form>
    {/if}
    {/if}
  {:else}
    {#if recording}<p class="recording" role="status">● 存证录制中</p>{/if}
    {#if transcribing}<p class="transcribing" role="status">AI 实时转写中 · 发言会被转写为文字并保存为会议记录</p>{/if}
    <p aria-live="polite">{status === "reconnecting" ? "网络变化，正在自动重连…" : "已连接 · 私有媒体"}{role === "listener" ? " · 只听" : role === "cohost" ? " · 协办人（仅可共享屏幕）" : ""}</p>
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
      {#if role === "host" && !consentRequired}
        {#if recording}
          <button disabled={busy} onclick={() => {
            if (window.confirm("停止后将封存本场录制，且不可再次开启。确定停止录制？")) void run(() => changeRecording(false));
          }}>停止录制</button>
        {:else if recordingStopped}
          <span>本场录制已停止，不可再次开启</span>
        {:else if !rosterManaged}
          <button disabled={busy} onclick={() => {
            if (window.confirm("启用后将录制当前及后续音视频，直至手动停止或会议结束。确认启用录制？")) {
              void run(() => changeRecording(true));
            }
          }}>开始录制</button>
        {/if}
      {/if}
      {#if role === "host" && transcriptionAvailable}
        {#if transcribing}
          <button aria-pressed="true" disabled={busy} onclick={() => void run(() => changeTranscription(false))}>停止实时转写</button>
        {:else}
          <button disabled={busy} onclick={() => {
            if (window.confirm("开启后，参会人的发言会实时发送至 AI 模型转写为文字，所有参会人都会看到提示。转写文字会保存到本工作区的「会议记录」，会后自动生成 AI 会议纪要；音频不保存。确认开启？")) {
              void run(() => changeTranscription(true));
            }
          }}>开启实时转写</button>
        {/if}
      {/if}
      {#if needsAudio}
        <button onclick={() => void run(() => room?.startAudio() ?? Promise.resolve())}>开启声音</button>
      {/if}
      <button aria-pressed={audioOnly} onclick={() => void run(toggleAudio)}>{audioOnly ? "恢复视频接收" : "纯音频省流模式"}</button>
      {#if canSpeak}
        <button disabled={busy} onclick={() => device("mic")}>{mic ? "关闭麦克风" : "开启麦克风"}</button>
        <button disabled={busy || audioOnly} onclick={() => device("camera")}>{camera ? "关闭摄像头" : "开启摄像头"}</button>
      {/if}
      {#if role !== "listener" && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function"}
        <button disabled={busy || audioOnly} onclick={() => device("screen")}>{screen ? "停止共享" : "共享屏幕"}</button>
      {/if}
      <button class="danger" onclick={disconnect}>离开</button>
      {#if role === "host" && !rosterManaged}
        <button disabled={busy} onclick={() => void run(async () => {
          await finishNote(roomId);
          await meetingSfuApi.end(roomId);
          disconnect();
        })}>结束大会</button>
      {/if}
    </div>
    {#if transcribing || segments.length}
      <section class="transcript" aria-labelledby="transcript-title">
        <header>
          <h3 id="transcript-title">实时转写</h3>
          <span class="hint">AI 生成，仅供参考</span>
          {#if segments.length}<button type="button" onclick={downloadTranscript}>下载文字记录</button>{/if}
        </header>
        {#if transcriptError && role === "host"}<p class="transcript-error" role="alert">{transcriptError}</p>{/if}
        {#if noteStatus && role === "host"}<p class="transcript-error" role="alert">{noteStatus}</p>{/if}
        {#if noting && role === "host"}
          <details class="note-meta">
            <summary>文字记录会保存到「会议记录」，结束后自动生成 AI 纪要 · 补充会议名称与背景</summary>
            <label>会议名称 <input maxlength="200" bind:value={noteTitle} onchange={() => void saveNoteMeta()} /></label>
            <label>背景与议程
              <textarea rows="3" maxlength="4000" bind:value={noteContext} onchange={() => void saveNoteMeta()}
                placeholder="例如：讨论债权审查进度与第二次债权人会议准备；可写下会上会提到的人名、公司名和专有名词，帮助 AI 准确理解。"></textarea>
            </label>
          </details>
        {/if}
        {#if segments.length || liveLines.length}
          <ol bind:this={transcriptList} aria-live="polite">
            {#each segments as segment (segment.seq)}
              <li>
                <div class="meta"><strong>{segment.speaker}</strong><time datetime={new Date(segment.at).toISOString()}>{new Date(segment.at).toLocaleTimeString("zh-CN", { hour12: false, timeZone: MEETING_TIME_ZONE })}</time></div>
                <p>{segment.text}</p>
              </li>
            {/each}
            {#each liveLines as line (line.speaker + line.at)}
              <li class="live" aria-live="off">
                <div class="meta"><strong>{line.speaker}</strong><span>正在说…</span></div>
                <p>{line.text}</p>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="empty">等待发言… 有人说话时文字会实时出现。</p>
        {/if}
      </section>
    {/if}
    {#if role === "host" && rosterManaged}
      <form onsubmit={(event) => { event.preventDefault(); void run(async () => {
        await meetingSfuApi.invite(roomId, inviteSubject, "cohost");
        feedback = "已授权协办人共享屏幕";
      }); }}>
        <label>协办人 <select required bind:value={inviteSubject}>
          <option value="">选择工作区成员</option>
          {#each contacts as contact (contact.subject)}
            <option value={contact.subject}>{contact.display_name || contact.email}</option>
          {/each}
        </select></label>
        <button disabled={busy}>指定协办人（仅共享屏幕）</button>
        <button type="button" onclick={() => void run(copyInvite)}>复制协办入场链接</button>
        <span>大会编号：{roomId}</span>
      </form>
    {:else if role === "host"}
      <form onsubmit={(event) => { event.preventDefault(); void run(async () => {
        await meetingSfuApi.invite(roomId, inviteSubject, inviteRole);
        await refreshAttendees();
      }); }}>
        <label>成员 <select required bind:value={inviteSubject}>
          <option value="">选择工作区成员</option>
          {#each contacts as contact (contact.subject)}
            <option value={contact.subject}>{contact.display_name || contact.email}</option>
          {/each}
        </select></label>
        <label>权限 <select bind:value={inviteRole}><option value="listener">只听</option><option value="speaker">发言</option></select></label>
        <button disabled={busy}>添加邀请</button>
        <button type="button" onclick={() => void run(copyInvite)}>复制参会链接</button>
        <span>大会编号：{roomId}</span>
      </form>
      <ul>
        {#each attendees.filter((person) => person.role !== "host") as person (person.id)}
          <li>
            {contacts.find((contact) => contact.subject === person.memberSubject)?.display_name
              || contacts.find((contact) => contact.subject === person.memberSubject)?.email
              || person.name}
            · {person.revoked ? "已移出" : person.role === "speaker" ? "发言" : "只听"}
            {#if !person.revoked}
              {#if person.role === "speaker"}
                <button disabled={busy} onclick={() => void run(async () => {
                  await meetingSfuApi.stopPublishing(roomId, person.id); await refreshAttendees();
                })}>停止其发布</button>
              {/if}
              <button disabled={busy} onclick={() => void run(async () => {
                await meetingSfuApi.kick(roomId, person.id); await refreshAttendees();
              })}>移出并禁重入</button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
  {#if error}
    <p role="alert">{error}</p>
    {#if !rosterManaged && status === "idle"}
      <p>可返回团队内部会议，邀请成员入会后继续文字合议。</p>
    {/if}
  {/if}
  {#if feedback}<p role="status">{feedback}</p>{/if}
</div>

<style>
  .recording { position: sticky; top: 0.5rem; z-index: 2; display: flex; width: fit-content; align-items: center; gap: 0.5rem; margin: 0; padding: 0.4rem 0.85rem; border-radius: var(--radius-pill); background: #a40018; color: #fff; font-size: var(--fs-sm); font-weight: 650; box-shadow: var(--shadow-md); }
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
  .transcript-error { color: var(--error); }
  .transcript li.live p { color: var(--text-2); }
  .transcript li.live .meta span { color: var(--text-3); font-size: var(--fs-xs, 12px); }
  .note-meta { display: grid; gap: 0.5rem; font-size: var(--fs-sm); color: var(--text-2); }
  .note-meta summary { cursor: pointer; }
  .note-meta label { display: grid; gap: 0.3rem; }
  .note-meta input, .note-meta textarea { width: 100%; font: inherit; }
  li { margin-block: 0.4rem; color: var(--text-2); }
</style>
