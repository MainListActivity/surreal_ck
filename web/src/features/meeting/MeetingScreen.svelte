<script lang="ts">
  import { createPageExit, refreshedSeat } from "../../lib/meeting/page-exit";
  import { participantId, presentParticipants } from "../../lib/meeting/participant-id";
  import { startIdleRefresh } from "../../lib/idle-refresh";
  import { meetingCatalog, meetingFeedback } from "../../lib/i18n/meeting";
  import { currentDraftNamespace, loadDrafts } from "../../lib/session-draft";
  import { clearMeetingPresenceDrafts as clearPresenceDrafts, saveMeetingPresence } from "../../lib/meeting-presence-draft";
  import { meetingZh } from "../../lib/i18n/meeting.zh";
  import { shellCatalog } from "../../lib/i18n/shell";
  import { PublicationDeadline, type MuteReason } from "../../lib/meeting/publication-guard";
  import { onDestroy, onMount } from "svelte";
  import { refreshBusyAttribute } from "../../lib/meeting/meeting-refresh-guard";
  import {
    Copy,
    LogIn,
    Mic,
    MicOff,
    MonitorUp,
    MonitorX,
    PhoneOff,
    Send,
    UserPlus,
    Users,
    Video,
    VideoOff,
  } from "@lucide/svelte";
  import DailyRecordingMedia from "./DailyRecordingMedia.svelte";
  import { dailyMediaApi } from "../../lib/meeting/v2";
  import MediaTrackView from "./MediaTrackView.svelte";
  import type PrivateMeetingView from "./PrivateMeeting.svelte";
  import { LEGACY_MEETING_MESH_LIMIT } from "@surreal-ck/shared/meeting-sfu";
  import GuestHostPanel from "./GuestHostPanel.svelte";
  import MeetingNotes from "./MeetingNotes.svelte";
  import { getSurreal } from "../../lib/surreal";
  import { trackKeyboardViewport } from "../../lib/keyboard-viewport";
  import { getCurrentWorkspace } from "../../lib/workspace-store.svelte";
  import { loadMembers, type WorkspaceMember } from "../../lib/members-data";
  import {
    checkMeetingSupport,
    readMeetingSupportEnv,
  } from "../../lib/meeting/browser-support";
  import { MeetingController, type MeetingPhase, type MeetingView } from "../../lib/meeting/controller";
  import { BrowserMeetingEdge, MAX_CHAT_BYTES } from "../../lib/meeting/edge";
  import { fetchMeetingIce } from "../../lib/meeting/ice";
  import {
    createLevelMeter,
    LocalMedia,
    type DeviceError,
  } from "../../lib/meeting/local-media";
  import {
    createMeetingRpc,
    meetingErrorCode,
    randomMeetingId,
    type MeetingInvitation,
  } from "../../lib/meeting/rpc";
  import type { MeetingSource } from "../../lib/meeting/sdp";
  import { createMeetingV1Connection } from "../../lib/meeting/v1-connection";
  import { createMeetingV2Rpc, isV2MeetingCode, meetingV2Capability } from "../../lib/meeting/v2";
  import {
    CHECKING_AVAILABILITY,
    loadMeetingAvailability,
    meetingAvailabilityNotice,
    type MeetingAvailability,
  } from "../../lib/meeting/availability";
  import { createRosterAdminApi } from "../../lib/meeting/roster-admin";

  const copy = $derived($meetingCatalog.messages.meetingScreen);
  const feedbackCopy = $derived($meetingCatalog.messages.feedback);
  const rosterCopy = $derived($meetingCatalog.messages.rosterMeetingAdmin);

  // M-05 浏览器会议：工作区内部成员免安装入会，与原生 App 共用 V1 网状房间。
  // 设备默认关闭，只在用户点击后申请权限；任何终态都立即 stop 全部本地轨道。
  type Stage = "lobby" | "prejoin" | "room" | "finished";
  type Pending = { kind: "create"; external?: boolean } | { kind: "join"; code: string };

  const support = $derived(checkMeetingSupport(readMeetingSupportEnv(), feedbackCopy));
  const v1Connection = createMeetingV1Connection(getCurrentWorkspace()?.dbName ?? "", getSurreal());
  const pageExit = createPageExit((sql, bindings) => v1Connection.query(sql, bindings));
  const socketRpc = createMeetingRpc(v1Connection);
  const rpc = {
    ...socketRpc,
    async leave(room: string, join: string) {
      const request = v1Connection.exitRequest(room, join);
      if (!request) return socketRpc.leave(room, join);
      return pageExit.leave(request);
    },
  };
  let unloading = false;
  const media = new LocalMedia(
    typeof navigator !== "undefined" && navigator.mediaDevices
      ? navigator.mediaDevices
      : { getUserMedia: () => Promise.reject(Object.assign(new Error("unsupported"), { name: "NotSupportedError" })) },
  );

  let audioNotice = $state<MuteReason | "speechPaused">();
  const seat = new PublicationDeadline(() => {
    media.setAudioState("paused");
    if (!audioNotice) audioNotice = "speechPaused";
  });
  const cutoff = new PublicationDeadline(() => {
    media.setAudioState("stopped");
    audioNotice = "speechUnconfirmed";
  });
  function clearSeat() {
    seat.clear();
    cutoff.clear();
  }
  function confirmSeat(until: number, stopAt: number) {
    // Check overdue timers before accepting a late response after sleep.
    cutoff.check();
    seat.check();
    if (!cutoff.arm(stopAt) || !seat.arm(until)) return;
    media.setAudioState("active");
    if (audioNotice === "speechPaused") audioNotice = undefined;
  }

  let stage = $state<Stage>("lobby");
  let pending = $state<Pending | null>(null);
  let joinCode = $state("");
  let lobbyError = $state<string | null>(null);
  let busy = $state(false);
  let invitations = $state<MeetingInvitation[]>([]);
  let members = $state<WorkspaceMember[]>([]);
  let local = $state<Record<MeetingSource, MediaStreamTrack | null>>({ microphone: null, camera: null, screen: null });
  let deviceErrors = $state<Partial<Record<MeetingSource, DeviceError>>>({});
  let level = $state(0);
  let view = $state<MeetingView | null>(null);
  let finishedPhase = $state<MeetingPhase | null>(null);
  let chatText = $state("");
  let chatNotice = $state<string | null>(null);
  let showInvite = $state(false);
  let inviteSelection = $state<string[]>([]);
  let inviteNotice = $state<string | null>(null);
  let copied = $state(false);
  let sfuMaxSeats = $state(0);
  let sfuInitialRoom = $state("");
  let PrivateMeeting = $state<typeof PrivateMeetingView>();
  let sfuOpen = $state(false);
  const workspace = $derived(getCurrentWorkspace());
  let rosterOpen = $state(false);
  let availability = $state<MeetingAvailability>(CHECKING_AVAILABILITY);
  const dailyCreateDisabled = $derived(availability.daily === "disabled");
  const availabilityNotice = $derived(meetingAvailabilityNotice(availability, workspace?.role === "admin", feedbackCopy));
  let rosterHostRoom = $state("");
  let rosterHostTitle = $state("");

  let controller: MeetingController | null = null;
  let unsubscribe: (() => void) | null = null;
  let stopInvitations: (() => void) | undefined;
  let membersRequest = 0;

  const unsubscribeMedia = media.subscribe((source, track) => {
    local = { ...local, [source]: track };
    void controller?.setLocalTrack(source, track);
  });

  const memberNames = $derived(new Map(members.map((m) => [participantId(m.id), m.displayName || m.email])));
  const peers = $derived(view?.peers ?? []);
  const present = $derived(presentParticipants(view?.localMember, peers));
  const inviteCandidates = $derived(
    members.filter((m) => !m.pending && !present.has(participantId(m.id))),
  );
  const chatPeers = $derived(peers.filter((p) => p.chat).length);

  function nameOf(member: string | null | undefined): string {
    if (!member) return copy.member;
    if (member.startsWith("guest:")) return copy.guest;
    if (member.startsWith("member:")) return copy.workspaceMember;
    return memberNames.get(participantId(member)) ?? member.replace(/^user:/, "");
  }

  function memberKey(id: string): string {
    return id.replace(/^user:/, "").replace(/^[⟨`]|[⟩`]$/g, "");
  }

  function refreshMembers(): void {
    const requested = ++membersRequest;
    void loadMembers(getSurreal()).then((rows) => {
      if (requested === membersRequest) members = rows;
    }).catch(() => undefined);
  }

  function toggleInvite(): void {
    showInvite = !showInvite;
    if (showInvite) refreshMembers();
  }

  async function refreshInvitations(): Promise<"ok" | "backoff"> {
    if (stage !== "lobby" || document.visibilityState !== "visible") return "ok";
    try {
      invitations = await rpc.invitations();
      return "ok";
    } catch {
      invitations = [];
      return "backoff";
    }
  }

  async function openPrivateMeeting(rosterRoom?: string): Promise<void> {
    try {
      PrivateMeeting ??= (await import("./PrivateMeeting.svelte")).default;
      if (rosterRoom) rosterHostRoom = rosterRoom;
      else sfuOpen = true;
    } catch {
      lobbyError = copy.privateLoadFailed;
    }
  }

  async function checkAvailability(): Promise<void> {
    const slug = workspace?.role === "admin" ? workspace.slug : "";
    availability = await loadMeetingAvailability({
      daily: () => rpc.capability(),
      guest: () => meetingV2Capability(),
      sfu: () => import("../../lib/meeting/sfu").then(({ meetingSfuApi }) => meetingSfuApi.availability()),
      roster: slug ? () => createRosterAdminApi(slug).list() : undefined,
    });
    sfuMaxSeats = availability.maxSeats;
  }

  function openRoster(): void {
    if (availability.roster === "disabled") {
      lobbyError = feedbackCopy.disabled.roster;
      return;
    }
    rosterOpen = true;
  }

  function closeRoster(): void {
    rosterOpen = false;
    rosterHostRoom = "";
  }

  function returnToTeamMeeting(): void {
    sfuOpen = false;
    if (sfuInitialRoom) {
      sfuInitialRoom = "";
      const url = new URL(window.location.href);
      url.searchParams.delete("sfu");
      window.history.replaceState(window.history.state, "", url);
    }
  }

  function networkRestored(): void {
    controller?.wake(true);
  }

  v1Connection.onReconnect(networkRestored);

  function wakeMeeting(): void {
    seat.check();
    cutoff.check();
    if (document.visibilityState === "visible") controller?.wake();
  }

  onMount(() => {
    if (support.kind !== "supported") return;
    const params = new URLSearchParams(window.location.search);
    sfuInitialRoom = params.get("sfu") ?? "";
    if (sfuInitialRoom) void openPrivateMeeting();
    void checkAvailability().then(() => {
      if (!sfuInitialRoom && params.get("roster") === "1" && workspace?.role === "admin") openRoster();
    });
    refreshMembers();
    stopInvitations = startIdleRefresh("invitations", refreshInvitations);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", networkRestored);
    document.addEventListener("visibilitychange", wakeMeeting);
    return () => {
      window.removeEventListener("online", networkRestored);
      document.removeEventListener("visibilitychange", wakeMeeting);
    };
  });

  onDestroy(() => {
    clearSeat();
    stopInvitations?.();
    if (typeof window !== "undefined") window.removeEventListener("pagehide", onPageHide);
    void (controller?.leave() ?? Promise.resolve()).finally(() => v1Connection.close());
    unsubscribe?.();
    unsubscribeMedia();
    media.stopAll();
  });

  function onPageHide(): void {
    unloading = true;
    controller?.leaveOnUnload();
    media.stopAll();
  }

  // 麦克风电平条：只在有麦克风轨道时运行。
  $effect(() => {
    const track = local.microphone;
    if (!track) {
      level = 0;
      return;
    }
    const meter = createLevelMeter(track);
    let frame = 0;
    const loop = () => {
      level = meter.read();
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(frame);
      meter.close();
    };
  });

  async function toggle(source: MeetingSource): Promise<void> {
    if (media.has(source)) {
      media.stop(source);
      return;
    }
    if (source === "microphone" && stage === "room" && (!seat.check() || !cutoff.check())) return;
    const error = await media.start(source);
    if (source === "microphone" && media.has(source)) audioNotice = undefined;
    deviceErrors = { ...deviceErrors, [source]: error ?? undefined };
  }

  function openPrejoin(next: Pending): void {
    lobbyError = null;
    if (next.kind === "create") {
      const gate = next.external ? availability.guest : availability.daily;
      if (gate === "disabled") {
        lobbyError = next.external ? feedbackCopy.disabled.guest : feedbackCopy.disabled.daily;
        return;
      }
    }
    if (next.kind === "join" && !/^[A-Za-z0-9]{4,64}$/.test(next.code.trim()) && !isV2MeetingCode(next.code.trim().toUpperCase())) {
      lobbyError = copy.invalidCode;
      return;
    }
    pending = next;
    stage = "prejoin";
  }

  function cancelPrejoin(): void {
    media.stopAll();
    pending = null;
    stage = "lobby";
    void refreshInvitations();
  }

  // 会话草稿捕获（P0 保全链）：在会状态持续写入——整页跳转重登录后
  // 大厅给出「回到会议」恢复入口。离开/终态即清除，不留陈旧席位。
  interface MeetingPresencePayload {
    code: string;
    host: boolean;
    title: string;
  }
  let meetingRestore = $state<MeetingPresencePayload | null>(null);
  let meetingRestoreChecked = false;

  let wasInRoomThisSession = false;
  // 入会时刻钉住的命名空间——写/读/清同一空间（实现见 meeting-presence-draft.ts，
  // dot 口径二：不混用当前库与原库；换号后迟到保存不重建旧草稿）。
  let presenceNamespace: string | null = null;
  function clearMeetingPresenceDrafts(): void {
    clearPresenceDrafts(presenceNamespace);
  }

  $effect(() => {
    if (stage === "room" && view?.room?.code) {
      // dot 口径（三轮）：只在「明确新入会」（本会话首次进房）绑定钉子；
      // 之后的房间状态更新一律沿旧钉——旧钉失效（切账号/切库）就拒绝保存，
      // 绝不重绑到新身份，否则旧会议席位会写进新账号空间。
      if (!wasInRoomThisSession) presenceNamespace = currentDraftNamespace();
      wasInRoomThisSession = true;
      const payload: MeetingPresencePayload = {
        code: view.room.code,
        host: view.isHost === true,
        title: "",
      };
      saveMeetingPresence(presenceNamespace, payload, window.location.pathname + window.location.search);
    } else if (!unloading && (stage === "lobby" || stage === "finished") && wasInRoomThisSession) {
      // 只在「本会话曾在会、随后退出或终止」时清除——大厅本身是恢复入口的
      // 落点，进大厅就清会把上一会话的席位草稿在恢复前销毁。
      wasInRoomThisSession = false;
      clearMeetingPresenceDrafts();
      presenceNamespace = null; // 离会清钉（dot②）
    }
  });

  // 恢复/忽略的对象是「当前空间」里的上一会话遗留（大厅尚未钉钉子），
  // 必须按当前空间真删——只藏卡不删草稿即泄漏（dot③）。
  function clearRestorablePresence(): void {
    clearPresenceDrafts(currentDraftNamespace());
  }

  function restoreMeetingPresence(): void {
    const entry = loadDrafts("meeting-presence")[0];
    const payload = entry?.value as MeetingPresencePayload | undefined;
    if (!payload?.code) return;
    clearRestorablePresence();
    joinCode = payload.code;
    meetingRestore = null;
    openPrejoin({ kind: "join", code: payload.code });
  }

  function discardMeetingPresence(): void {
    clearRestorablePresence();
    meetingRestore = null;
  }

  $effect(() => {
    // 大厅挂载后一次性检查可恢复席位（仅恢复入口，不自动进会——
    // 设备授权与入会决定必须用户亲手做）。
    if (stage !== "lobby" || meetingRestoreChecked) return;
    meetingRestoreChecked = true;
    const entry = loadDrafts("meeting-presence")[0];
    const payload = entry?.value as MeetingPresencePayload | undefined;
    if (payload?.code) meetingRestore = payload;
  });

  async function enter(): Promise<void> {
    if (!pending || busy) return;
    busy = true;
    lobbyError = null;
    const v2 = pending.kind === "create" ? pending.external : isV2MeetingCode(pending.code.trim().toUpperCase());
    if (!v2) void pageExit.prepare().catch(() => {});
    const next = new MeetingController({
      deferPageExit(room, join, attempt) {
        const request = v1Connection.exitRequest(room.id, join);
        if (request && presenceNamespace && presenceNamespace === currentDraftNamespace()) {
          pageExit.defer(request, presenceNamespace, room.code, attempt);
        }
        return true;
      },
      recoverV1Seat: !v2,
      onMeshLease: confirmSeat,
      onAuthorizationLost: reason => { audioNotice = reason; },
      rpc: v2 ? createMeetingV2Rpc("member", undefined, () => controller?.view.media?.generation ?? 0) : rpc,
      fetchIce: fetchMeetingIce,
      ...(v2 ? { releaseForHandoff: () => { clearSeat(); return media.releaseForHandoff(); }, acknowledgeHandoff: (room: string, join: string, gen: number) => dailyMediaApi("member", room, join).ack(gen) } : {}),
      createEdge: (options) => new BrowserMeetingEdge(options),
      localTrack: (source) => media.track(source),
      randomId: randomMeetingId,
      onTerminated: (phase) => {
        clearSeat();
        media.stopAll();
        finishedPhase = phase;
        stage = "finished";
      },
    });
    controller = next;
    const resume = !v2 && pending.kind === "join"
      ? refreshedSeat(currentDraftNamespace(), pending.code.trim().toUpperCase()) : undefined;
    let boundJoin: string | undefined;
    unsubscribe = next.subscribe(value => {
      view = value;
      if (v2 || value.phase !== "live" || !value.room || !value.localJoin || boundJoin === value.localJoin) return;
      const request = v1Connection.exitRequest(value.room.id, value.localJoin);
      if (request) {
        boundJoin = value.localJoin;
        void pageExit.bind(request, randomMeetingId(), resume);
      }
    });
    try {
      if (pending.kind === "create") await next.create();
      else {
        const code = pending.code.trim().toUpperCase();
        await next.join(code, resume);
      }
      stage = "room";
    } catch (error) {
      lobbyError = feedbackCopy.rpc[meetingErrorCode(error)];
      unsubscribe?.();
      unsubscribe = null;
      controller = null;
      view = null;
      stage = "prejoin";
    } finally {
      busy = false;
    }
  }

  async function promoteRecording() {
    if (busy || !view?.room || !view.localJoin || !view.isHost || !confirm($meetingCatalog.messages.privateMeeting.confirmStartRecording)) return;
    busy = true;
    try { await dailyMediaApi("member", view.room.id, view.localJoin).promote(); await controller?.tick(); }
    catch (e) { inviteNotice = feedbackCopy.rpc[meetingErrorCode(e)]; }
    finally { busy = false; }
  }

  async function leave(): Promise<void> {
    media.stopAll();
    await controller?.leave();
  }

  async function endMeeting(): Promise<void> {
    if (!confirm(copy.confirmEnd)) return;
    await controller?.end();
  }

  function backToLobby(): void {
    unsubscribe?.();
    unsubscribe = null;
    controller = null;
    view = null;
    pending = null;
    finishedPhase = null;
    audioNotice = undefined;
    chatText = "";
    stage = "lobby";
    void refreshInvitations();
  }

  function sendChat(event: SubmitEvent): void {
    event.preventDefault();
    const text = chatText.trim();
    if (!text || !controller) return;
    if (new TextEncoder().encode(text).length > MAX_CHAT_BYTES) {
      chatNotice = copy.messageTooLong;
      return;
    }
    const delivered = controller.sendChat(text);
    chatText = "";
    chatNotice =
      peers.length === 0
        ? null
        : delivered < peers.length
          ? copy.chatDeliveryNotice
          : null;
  }

  async function sendInvites(): Promise<void> {
    if (!controller || inviteSelection.length === 0) return;
    try {
      const invited = await controller.invite(inviteSelection.map(memberKey));
      inviteNotice = copy.invitedCount(invited.length);
      inviteSelection = [];
      showInvite = false;
    } catch (error) {
      inviteNotice = feedbackCopy.rpc[meetingErrorCode(error)];
    }
  }

  async function copyCode(): Promise<void> {
    const code = view?.room?.code;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      copied = false;
    }
  }

  const STATUS_LABELS = $derived({
    waiting: copy.waiting,
    connecting: copy.connecting,
    direct: copy.direct,
    relay: copy.relay,
    failed: copy.reconnecting,
  });

  const FINISHED_MESSAGES: Partial<Record<MeetingPhase, string>> = $derived({
    ended: copy.ended,
    left: copy.left,
    removed: copy.removed,
    failed: copy.joinFailed,
  });
</script>

<section class="meeting" data-testid="meeting-screen" data-refresh-busy={refreshBusyAttribute(stage === "room")}>
  {#if support.kind === "in-app"}
    <div class="notice-card" data-testid="meeting-in-app">
      <h2>{copy.openSystemBrowser}</h2>
      <p>{feedbackCopy.browser[support.app]}{copy.embeddedBrowserNotice}</p>
      <p class="strong">{feedbackCopy.openSystemBrowser}</p>
    </div>
  {:else if support.kind === "unsupported"}
    <div class="notice-card" data-testid="meeting-unsupported">
      <h2>{copy.unsupportedBrowser}</h2>
      <p>{support.reason}{copy.supportedBrowsers}</p>
    </div>
  {:else if sfuOpen && PrivateMeeting}
    <PrivateMeeting initialRoom={sfuInitialRoom} initialSeats={LEGACY_MEETING_MESH_LIMIT} maxSeats={sfuMaxSeats} onback={returnToTeamMeeting} />
  {:else if rosterOpen && workspace?.role === "admin" && workspace.slug}
    {#key workspace.slug}
      {#await import("./RosterMeetingAdmin.svelte")}
        <div class="card" data-testid="roster-loading">
          <p role="status">{$shellCatalog.messages.loadingPage}</p>
          <button type="button" onclick={closeRoster}>{rosterCopy.back}</button>
        </div>
      {:then { default: RosterMeetingAdmin }}
        <RosterMeetingAdmin slug={workspace.slug} onhost={(room, title) => { rosterHostTitle = title; void openPrivateMeeting(room); }}
          onend={(room) => { if (room === rosterHostRoom) rosterHostRoom = ""; }} onback={closeRoster} />
      {:catch}
        <div class="card">
          <p role="alert">{rosterCopy.actionFailed}</p>
          <button type="button" onclick={closeRoster}>{rosterCopy.back}</button>
        </div>
      {/await}
      {#if rosterHostRoom && PrivateMeeting}
        {#key rosterHostRoom}
          <PrivateMeeting initialRoom={rosterHostRoom} initialSeats={LEGACY_MEETING_MESH_LIMIT} maxSeats={sfuMaxSeats}
            rosterManaged meetingTitle={rosterHostTitle} onback={() => { rosterHostRoom = ""; }} />
        {/key}
      {/if}
      {#if lobbyError}<p class="error" role="alert">{lobbyError}</p>{/if}
    {/key}
  {:else if stage === "lobby"}
    <header class="head">
      <h1>{copy.meetings}</h1>
    </header>
    {#if availabilityNotice}
      <div class={`availability ${availabilityNotice.tone}`} data-testid="meeting-availability"
        role={availabilityNotice.tone === "warning" ? "alert" : "status"}>
        {#each availabilityNotice.lines as line (line)}<p>{line}</p>{/each}
      </div>
    {/if}
    {#if workspace?.role === "admin" && workspace.slug}
      <section class="card creditor-meeting" aria-labelledby="creditor-meeting-title">
        <div>
          <h2 id="creditor-meeting-title">{copy.creditorMeeting}</h2>
          <p>{copy.creditorMeetingDescription}</p>
        </div>
        <button class="primary" data-testid="meeting-roster-admin" disabled={availability.roster === "disabled"}
          title={availability.roster === "disabled" ? feedbackCopy.disabled.roster : undefined}
          onclick={openRoster}>{copy.manageCreditorMeetings}</button>
      </section>
    {/if}
    <div class="lobby">
      <div class="card">
        <h2>{copy.internalMeeting}</h2>
        <p>{copy.internalMeetingIntro} {LEGACY_MEETING_MESH_LIMIT} {copy.internalMeetingLimitSuffix}</p>
        <button class="primary" data-testid="meeting-create" disabled={dailyCreateDisabled}
          title={dailyCreateDisabled ? feedbackCopy.disabled.daily : undefined} onclick={() => openPrejoin({ kind: "create" })}>
          <Video size={16} />{copy.startTeamMeeting}
        </button>
        <button data-testid="meeting-create-guest" disabled={availability.guest === "disabled"}
          title={availability.guest === "disabled" ? feedbackCopy.disabled.guest : undefined}
          onclick={() => openPrejoin({ kind: "create", external: true })}>{copy.createGuestMeeting}</button>
      </div>
      {#if meetingRestore}
        <div class="card restore-card" data-testid="meeting-restore-card">
          <h2>{copy.restoreTitle}</h2>
          <p class="restore-text">
            {copy.restoreText(meetingRestore.host ? copy.restoreHost : copy.restoreGuest, meetingRestore.code)}
          </p>
          <div class="restore-actions">
            <button type="button" class="primary" data-testid="meeting-restore-join" onclick={restoreMeetingPresence}>
              {copy.restoreRejoin}
            </button>
            <button type="button" data-testid="meeting-restore-discard" onclick={discardMeetingPresence}>
              {copy.restoreDismiss}
            </button>
          </div>
        </div>
      {/if}
      <form class="card" onsubmit={(e) => { e.preventDefault(); openPrejoin({ kind: "join", code: joinCode }); }}>
        <h2>{copy.joinMeeting}</h2>
        <input
          data-testid="meeting-code-input"
          placeholder={copy.meetingCodePlaceholder}
          autocomplete="off"
          autocapitalize="characters"
          bind:value={joinCode}
        />
        <button class="primary" type="submit" data-testid="meeting-join"><LogIn size={16} />{copy.join}</button>
      </form>
      <div class="card">
        <h2>{copy.activeMeetings}</h2>
        {#if invitations.length === 0}
          <p class="muted">{copy.noActiveInvites}</p>
        {:else}
          <ul class="invites">
            {#each invitations as invitation (invitation.room)}
              <li>
                <span>{nameOf(invitation.host)} {copy.hostMeetingSuffix} {invitation.code}</span>
                <button onclick={() => openPrejoin({ kind: "join", code: invitation.code })}>{copy.join}</button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>
    <details class="card private-entry">
      <summary>{copy.privateMeetingSummary}</summary>
      {#if availability.sfu === "checking"}
        <p role="status">{copy.checkingMedia}</p>
      {:else if availability.sfu !== "enabled"}
        <p>{copy.mediaUnavailable}</p>
      {/if}
      {#if availability.sfu === "enabled"}
        <button onclick={() => void openPrivateMeeting()}>{copy.openPrivateMeeting}</button>
      {/if}
    </details>
    <MeetingNotes />
    {#if lobbyError}<p class="error" role="alert">{lobbyError}</p>{/if}
  {:else if stage === "prejoin"}
    <header class="head">
      <h1>{pending?.kind === "create" ? copy.startMeeting : copy.joinByCode(pending?.kind === "join" ? pending.code.toUpperCase() : "")}</h1>
      <p>{copy.deviceIntro}</p>
    </header>
    <div class="prejoin">
      <div class="preview">
        {#if local.camera}
          <MediaTrackView track={local.camera} kind="video" mirror label={copy.cameraPreview} />
        {:else}
          <div class="placeholder"><VideoOff size={32} /><span>{copy.cameraInactive}</span></div>
        {/if}
      </div>
      <div class="device-panel">
        <button class:on={!!local.microphone} data-testid="prejoin-mic" onclick={() => toggle("microphone")}>
          {#if local.microphone}<Mic size={16} />{copy.muteMic}{:else}<MicOff size={16} />{copy.unmuteMic}{/if}
        </button>
        <div class="meter" aria-label={copy.micLevel}><span style={`width:${Math.round(level * 100)}%`}></span></div>
        {#if deviceErrors.microphone}<p class="warn">{copy.micPrefix}{feedbackCopy.device[deviceErrors.microphone]}{copy.listenOnlySuffix}</p>{/if}
        <button class:on={!!local.camera} data-testid="prejoin-camera" onclick={() => toggle("camera")}>
          {#if local.camera}<Video size={16} />{copy.turnCameraOff}{:else}<VideoOff size={16} />{copy.turnCameraOn}{/if}
        </button>
        {#if deviceErrors.camera}<p class="warn">{copy.cameraPrefix}{feedbackCopy.device[deviceErrors.camera]}{copy.audioOnlySuffix}</p>{/if}
        <div class="actions">
          <button onclick={cancelPrejoin}>{copy.back}</button>
          <button class="primary" data-testid="prejoin-enter" disabled={busy} onclick={enter}>
            {busy ? copy.joining : copy.enter}
          </button>
        </div>
        {#if lobbyError}<p class="error" role="alert">{lobbyError}</p>{/if}
      </div>
    </div>
  {:else if stage === "room" && view}
    <div class="room" use:trackKeyboardViewport data-testid="meeting-room">
      <div class="room-bar">
        <span class="code" data-testid="meeting-code">{copy.meetingCode} {view.room?.code}</span>
        <button class="icon" onclick={copyCode} aria-label={copy.copyMeetingCode}><Copy size={14} />{copied ? copy.copied : copy.copyCode}</button>
        <span class="count"><Users size={14} />{view.memberCount ?? peers.length + 1} {copy.participantSuffix}</span>
        {#if view.overflow > 0}<span class="warn">{copy.overflowPrefix} {view.overflow} {copy.overflowSuffix}</span>{/if}
        {#if peers.some((peer) => peer.reconnecting) || view.absent?.some((row) => row.reconnecting)}
          <span class="warn" role="status" data-testid="meeting-reconnecting">{copy.reconnectingAudio}</span>
        {/if}
        {#if audioNotice}<span role="status">{$meetingCatalog.messages.privateMeeting[audioNotice]}</span>{/if}
        {#if view.error}<span class="error">{meetingFeedback(view.error, meetingZh.feedback.rpc, feedbackCopy.rpc)}</span>{/if}
      </div>
      {#if view.media && view.media.topology !== "mesh" && view.room && view.localJoin}
        {#key view.room.id + ":" + view.media.generation}
          <DailyRecordingMedia state={view.media} ready={!!view.handoffReady} api={dailyMediaApi("member", view.room.id, view.localJoin)} host={view.isHost} {leave} end={endMeeting} />
        {/key}
        {#if view.isHost}<GuestHostPanel room={view.room.id} join={view.localJoin} piggyback={view.hostGuests} />{/if}
      {:else}
      <div class="stage-grid" class:solo={peers.length === 0}>
        <div class="tile self">
          {#if local.screen}
            <MediaTrackView track={local.screen} kind="video" label={copy.myShare} />
          {:else if local.camera}
            <MediaTrackView track={local.camera} kind="video" mirror label={copy.myVideo} />
          {:else}
            <div class="placeholder"><span>{nameOf(view.localMember)}{copy.selfSuffix}</span></div>
          {/if}
          <span class="tag">{copy.you}{view.isHost ? copy.hostSuffix : ""}{local.microphone ? "" : copy.mutedSuffix}</span>
        </div>
        {#each peers as peer (peer.joinId)}
          <div class="tile" data-testid="meeting-peer" data-status={peer.status}>
            {#if peer.tracks.screen}
              <MediaTrackView track={peer.tracks.screen} kind="video" label={copy.peerShare(nameOf(peer.member))} />
            {:else if peer.tracks.camera}
              <MediaTrackView track={peer.tracks.camera} kind="video" label={nameOf(peer.member)} />
            {:else}
              <div class="placeholder"><span>{nameOf(peer.member)}</span></div>
            {/if}
            {#if peer.tracks.screen && peer.tracks.camera}
              <div class="pip"><MediaTrackView track={peer.tracks.camera} kind="video" label={nameOf(peer.member)} /></div>
            {/if}
            {#if peer.tracks.microphone}
              <MediaTrackView track={peer.tracks.microphone} kind="audio" label={copy.peerAudio(nameOf(peer.member))} />
            {/if}
            <span class="tag">{nameOf(peer.member)}{view.room?.host === peer.member ? copy.hostSuffix : ""} · {peer.reconnecting ? copy.reconnectingPeer : STATUS_LABELS[peer.status]}</span>
          </div>
        {/each}
      </div>
      <aside class="side">
        <h3>{copy.member}</h3>
        <ul class="members" data-testid="meeting-members">
          <li>{nameOf(view.localMember)}{copy.selfSuffix}</li>
          {#each peers as peer (peer.joinId)}
            <li>{nameOf(peer.member)} <small>{peer.reconnecting ? copy.reconnectingPeer : STATUS_LABELS[peer.status]}</small></li>
          {/each}
        </ul>
        {#each view.absent ?? [] as row (row.member)}
          <div data-testid="meeting-absent" role="status">{nameOf(row.member)} · {row.reconnecting ? copy.reconnectingPeer : copy.peerLeft}</div>
        {/each}
        {#if view.isHost}
          <button onclick={toggleInvite}><UserPlus size={14} />{copy.inviteMembers}</button>
          {#if showInvite}
            <div class="invite-box">
              {#each inviteCandidates as member (member.id)}
                <label><input type="checkbox" value={member.id} bind:group={inviteSelection} />{member.displayName || member.email}</label>
              {:else}
                <p class="muted">{copy.noMembersToInvite}</p>
              {/each}
              <button class="primary" disabled={inviteSelection.length === 0} onclick={sendInvites}>{copy.sendInvites}</button>
            </div>
          {/if}
          {#if inviteNotice}<p class="muted">{inviteNotice}</p>{/if}
          {#if view.room && view.localJoin && isV2MeetingCode(view.room.code)}
            {#if view.media?.topology === "mesh"}<button data-testid="daily-promote-recording" disabled={busy} onclick={promoteRecording}>{$meetingCatalog.messages.privateMeeting.startRecording}</button>{/if}
            <GuestHostPanel room={view.room.id} join={view.localJoin} piggyback={view.hostGuests} />
          {/if}
        {/if}
        <h3>{copy.chat}</h3>
        <ol class="chat" data-testid="meeting-chat">
          {#each view.chat as entry (entry.id)}
            <li class:self={entry.self}><b>{entry.self ? copy.you : nameOf(entry.member)}</b>{entry.text}</li>
          {/each}
        </ol>
        <form class="chat-form" onsubmit={sendChat}>
          <input data-testid="meeting-chat-input" placeholder={chatPeers > 0 ? copy.sendMessage : copy.waitingForChat} bind:value={chatText} />
          <button type="submit" aria-label={copy.send}><Send size={14} /></button>
        </form>
        {#if chatNotice}<p class="muted">{chatNotice}</p>{/if}
      </aside>
      <div class="controls">
        <button class:on={!!local.microphone} data-testid="room-mic" onclick={() => toggle("microphone")} aria-label={copy.microphone}>
          {#if local.microphone}<Mic size={18} />{:else}<MicOff size={18} />{/if}<span>{copy.microphone}</span>
        </button>
        <button class:on={!!local.camera} data-testid="room-camera" onclick={() => toggle("camera")} aria-label={copy.camera}>
          {#if local.camera}<Video size={18} />{:else}<VideoOff size={18} />{/if}<span>{copy.camera}</span>
        </button>
        {#if support.canShareScreen}
          <button class:on={!!local.screen} data-testid="room-screen" onclick={() => toggle("screen")} aria-label={copy.shareScreen}>
            {#if local.screen}<MonitorX size={18} />{:else}<MonitorUp size={18} />{/if}<span>{local.screen ? copy.stopSharing : copy.shareScreen}</span>
          </button>
        {/if}
        <button class="danger" data-testid="room-leave" onclick={leave}><PhoneOff size={18} /><span>{copy.leave}</span></button>
        {#if view.isHost}
          <button class="danger solid" data-testid="room-end" onclick={endMeeting}><span>{copy.endMeeting}</span></button>
        {/if}
      </div>
      {#if deviceErrors.camera || deviceErrors.microphone || deviceErrors.screen}
        <p class="warn device-warn">
          {#each Object.entries(deviceErrors) as [source, error] (source)}
            {#if error}<span>{source === "microphone" ? copy.microphone : source === "camera" ? copy.camera : copy.screenSharing}：{feedbackCopy.device[error]}</span>{/if}
          {/each}
        </p>
      {/if}
      {/if}
    </div>
  {:else if stage === "finished"}
    <div class="notice-card" data-testid="meeting-finished">
      <h2>{FINISHED_MESSAGES[finishedPhase ?? "left"] ?? copy.ended}</h2>
      {#if audioNotice && audioNotice !== "speechPaused"}<p role="status">{$meetingCatalog.messages.privateMeeting[audioNotice]}</p>{/if}
      <p>{copy.releasedDevices}</p>
      <button class="primary" onclick={backToLobby}>{copy.backToMeetings}</button>
    </div>
  {/if}
</section>

<style>
  .restore-card {
    border-color: var(--accent-300, #c7d2fe);
    background: var(--accent-50, #eef2ff);
  }
  .restore-text {
    margin: 0 0 8px;
    font-size: 13px;
  }
  .restore-actions {
    display: flex;
    gap: 8px;
  }

  .meeting {
    padding: 24px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-height: 100%;
    box-sizing: border-box;
    color: var(--text-1);
  }
  .head h1 {
    margin: 0 0 4px;
    font-size: 20px;
  }
  .head p,
  .muted {
    margin: 0;
    color: var(--text-3);
    font-size: 13px;
  }
  .availability {
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 14px;
    margin-bottom: 16px;
    font-size: 13px;
    background: var(--surface);
  }
  .availability.warning {
    border-color: var(--warning);
    color: var(--warning);
  }
  .availability p {
    margin: 0;
  }
  .lobby {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 16px;
  }
  .card,
  .notice-card {
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .notice-card {
    max-width: 460px;
    margin: 40px auto;
    text-align: center;
    align-items: center;
  }
  .card h2,
  .notice-card h2 {
    margin: 0;
    font-size: 15px;
  }
  .card p,
  .notice-card p {
    margin: 0;
    font-size: 13px;
    color: var(--text-2);
  }
  .creditor-meeting { flex-direction: row; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px 20px; margin-bottom: 16px; border-color: color-mix(in srgb, var(--primary) 35%, var(--border)); background: color-mix(in srgb, var(--primary) 5%, var(--surface)); }
  .creditor-meeting > div { display: grid; gap: 4px; flex: 1 1 280px; }
  .creditor-meeting h2 { font-size: 16px; }
  .private-entry { display: block; }
  .private-entry summary { cursor: pointer; font-weight: 600; }
  .private-entry p, .private-entry button { margin-top: 10px; }
  .strong {
    font-weight: 600;
    color: var(--primary) !important;
    font-size: 15px !important;
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-1);
    border-radius: 8px;
    padding: 8px 12px;
    cursor: pointer;
    font: inherit;
    font-size: 13px;
  }
  button:disabled {
    opacity: 0.6;
    cursor: default;
  }
  button.primary {
    background: var(--primary);
    border-color: var(--primary);
    color: #fff;
  }
  button.on {
    border-color: var(--primary);
    color: var(--primary);
  }
  button.danger {
    color: var(--error);
    border-color: var(--error);
  }
  button.danger.solid {
    background: var(--error);
    color: #fff;
  }
  input {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
    font: inherit;
    font-size: 14px;
    background: var(--surface);
    color: var(--text-1);
    min-width: 0;
  }
  .invites {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 13px;
  }
  .invites li {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .error {
    color: var(--error);
    font-size: 13px;
    margin: 0;
  }
  .warn {
    color: var(--warning);
    font-size: 12px;
    margin: 0;
  }
  .prejoin {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(240px, 1fr);
    gap: 16px;
  }
  .preview,
  .tile {
    position: relative;
    background: #1d1f24;
    border-radius: 10px;
    overflow: hidden;
    aspect-ratio: 4 / 3;
  }
  .placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    color: #c9ccd3;
    font-size: 14px;
  }
  .device-panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .meter {
    height: 6px;
    border-radius: 3px;
    background: var(--soft);
    overflow: hidden;
  }
  .meter span {
    display: block;
    height: 100%;
    background: var(--success);
    transition: width 80ms linear;
  }
  .actions {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
    margin-top: auto;
  }
  .room {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 280px;
    grid-template-rows: auto minmax(0, 1fr) auto;
    grid-template-areas: "bar bar" "grid side" "controls controls";
    gap: 12px;
    min-height: calc(100vh - 48px);
  }
  .room-bar {
    grid-area: bar;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 13px;
  }
  .code {
    font-weight: 600;
    letter-spacing: 0.5px;
  }
  .count {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--text-2);
  }
  button.icon {
    padding: 4px 8px;
  }
  .stage-grid {
    grid-area: grid;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    align-content: start;
  }
  .stage-grid.solo {
    grid-template-columns: minmax(0, 1fr);
  }
  .tag {
    position: absolute;
    left: 8px;
    bottom: 8px;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    font-size: 12px;
    padding: 2px 8px;
    border-radius: 6px;
  }
  .pip {
    position: absolute;
    right: 8px;
    bottom: 8px;
    width: 28%;
    aspect-ratio: 4 / 3;
    border-radius: 6px;
    overflow: hidden;
    border: 1px solid rgba(255, 255, 255, 0.4);
  }
  .side {
    grid-area: side;
    display: flex;
    flex-direction: column;
    gap: 8px;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    background: var(--surface);
    min-height: 0;
  }
  .side h3 {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-2);
  }
  .members,
  .chat {
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: 13px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .members small {
    color: var(--text-3);
  }
  .chat {
    flex: 1;
    overflow-y: auto;
    min-height: 120px;
    word-break: break-word;
  }
  .chat b {
    margin-right: 6px;
  }
  .chat li.self b {
    color: var(--primary);
  }
  .chat-form {
    display: flex;
    gap: 6px;
  }
  .chat-form input {
    flex: 1;
    min-width: 0;
  }
  .invite-box {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
    max-height: 180px;
    overflow-y: auto;
  }
  .controls {
    grid-area: controls;
    display: flex;
    justify-content: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .device-warn {
    grid-column: 1 / -1;
    display: flex;
    gap: 12px;
    justify-content: center;
  }

  /* 手机竖屏（iOS Safari / Android Chrome）：单列布局，控制条固定在底部。 */
  @media (pointer: coarse) {
    input { font-size: 16px; }
  }

  @media (max-width: 720px) {
    .meeting {
      padding: 12px;
    }
    .prejoin {
      grid-template-columns: minmax(0, 1fr);
    }
    .room {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas: "bar" "grid" "side" "controls";
      min-height: auto;
      padding-bottom: 72px;
    }
    .stage-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .controls {
      position: fixed;
      left: 0;
      right: 0;
      bottom: var(--keyboard-viewport-bottom-inset, 0px);
      padding: 10px max(10px, env(safe-area-inset-left)) calc(10px + env(safe-area-inset-bottom));
      background: var(--surface);
      border-top: 1px solid var(--border);
      z-index: 10;
      gap: 6px;
    }
    .controls button span {
      display: none;
    }
    .controls button.solid span {
      display: inline;
    }
  }

  @media (max-width: 960px) {
    .lobby :is(button, input), .private-entry :is(summary, button) { min-width: 40px; min-height: 40px; }
  }
</style>
