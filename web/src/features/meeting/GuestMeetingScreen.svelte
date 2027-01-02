<script lang="ts">
  import { getWebRuntimeConfig } from "../../runtime-config";
  import QuotaToast from "../../components/quota/QuotaToast.svelte";
  import { localeTag } from "../../lib/i18n/locale";
  import { meetingCatalog } from "../../lib/i18n/meeting";
  import JijiSupportWidget from "../../components/JijiSupportWidget.svelte";
  import PublicTurnstile from "../../components/PublicTurnstile.svelte";
  import WorkspaceLanguagePicker from "../../components/WorkspaceLanguagePicker.svelte";
  import { selectPublicLocale } from "../../lib/i18n/public-locale";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Alert } from "$lib/components/ui/alert/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import { Camera, CameraOff, CircleAlert, LogOut, Mic, MicOff, MonitorUp, Send } from "@lucide/svelte";
  import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";

  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  const challengeRequired = import.meta.env.PROD || !!getWebRuntimeConfig()?.turnstileSiteKey;
  import { onMount, untrack } from "svelte";
  import { refreshBusyAttribute } from "../../lib/meeting/meeting-refresh-guard";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { checkMeetingSupport, readMeetingSupportEnv } from "../../lib/meeting/browser-support";
  import { MeetingController, type MeetingView } from "../../lib/meeting/controller";
  import { BrowserMeetingEdge } from "../../lib/meeting/edge";
  import { LocalMedia } from "../../lib/meeting/local-media";
  import { meetingErrorCode, randomMeetingId } from "../../lib/meeting/rpc";
  import type { MeetingSource } from "../../lib/meeting/sdp";
  import { connectGuest, createMeetingV2Rpc, fetchGuestIce, meetingV2Request } from "../../lib/meeting/v2";
  import DailyRecordingMedia from "./DailyRecordingMedia.svelte";
  import { dailyMediaApi } from "../../lib/meeting/v2";
  import MediaTrackView from "./MediaTrackView.svelte";

  const copy = $derived($meetingCatalog.messages.guestMeetingScreen);
  const feedbackCopy = $derived($meetingCatalog.messages.feedback);

  let { token }: { token: string } = $props();
  const support = checkMeetingSupport(readMeetingSupportEnv());
  const media = new LocalMedia(navigator.mediaDevices ?? {
    getUserMedia: () => Promise.reject(new Error("not supported")),
  });
  let stage = $state<"form" | "waiting" | "live" | "finished">(untrack(() => token) ? "form" : "waiting");
  let name = $state("");
  let code = $state("");
  let error = $state("");
  let busy = $state(false);
  let devices = $state<MediaDeviceInfo[] | null | undefined>();
  let local = $state<Partial<Record<MeetingSource, MediaStreamTrack | null>>>({});
  let view = $state<MeetingView | null>(null);
  let chat = $state("");
  let activeConnection = $state("");
  let grant: MeetingController | null = null;
  let unwatch: (() => void) | undefined;
  let active = true;
  let poller: AdaptivePoller | undefined;

  async function toggle(source: MeetingSource) {
    if (media.has(source)) {
      media.stop(source);
    } else {
      const before = stage;
      const issue = await media.start(source);
      if (!active || stage !== before) {
        media.stop(source);
        return;
      }
      error = issue ? feedbackCopy.device[issue] : "";
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || (challengeRequired && !turnstileToken)) return;
    busy = true;
    error = "";
    try {
      await meetingV2Request("guest", { op: "open", token, code, name, turnstileToken }, AbortSignal.timeout(10000));
      token = "";
      code = "";
      media.stopAll();
      stage = "waiting";
      poller?.nudge();
    } catch (cause) {
      const reason = meetingErrorCode(cause);
      error = reason === "rate_limited" ? copy.tooManyAttempts : reason === "unavailable" ? copy.serviceUnavailable : copy.invalidAccess;
    } finally {
      resetTurnstile();
      busy = false;
    }
  }

  async function poll() {
    if (!active || stage !== "waiting" || busy) return;
    busy = true;
    try {
      const status = await meetingV2Request<{ status: "waiting" | "admitted" }>("guest", { op: "status" }, AbortSignal.timeout(2200));
      if (!active || status.status !== "admitted") return;
      const requested = Date.now();
      const { connection, snapshot } = await connectGuest();
      if (!active) return;
      activeConnection = connection;
      const controller = new MeetingController({
        releaseForHandoff: () => media.releaseForHandoff(),
        acknowledgeHandoff: (room, join, gen) => dailyMediaApi("guest", room, join, connection).ack(gen),
        rpc: createMeetingV2Rpc("guest", connection, () => grant?.view.media?.generation ?? 0),
        fetchIce: () => fetchGuestIce(connection, grant?.view.media?.generation ?? 0),
        createEdge: (options) => new BrowserMeetingEdge(options),
        localTrack: (source) => media.track(source),
        randomId: randomMeetingId,
        // 服务端访客租约 45 秒；客户端死线略短，保证心跳链彻底静默时
        // 先在本地收场，而不是等到被服务端 prune 才发现。心跳随会议节拍
        // 自适应（信令活跃 1.5s、稳态 10s），45s 预算容忍连续多次失败。
        authorizationLeaseMs: 40_000,
        onAuthorizationLost: reason => { error = $meetingCatalog.messages.privateMeeting[reason]; },
        onTerminated: () => { media.stopAll(); stage = "finished"; },
      });
      grant = controller;
      unwatch = controller.subscribe((next) => (view = next));
      stage = "live";
      await controller.attach(snapshot, requested);
    } catch (cause) {
      if (active && (isTerminalPollingError(cause) || meetingErrorCode(cause) === "expired")) {
        media.stopAll();
        stage = "finished";
      }
      throw cause;
    } finally {
      busy = false;
    }
  }

  function pagehide() {
    grant?.leaveOnUnload();
    media.stopAll();
  }

  onMount(() => {
    if (support.kind === "supported" && stage === "form") {
      void navigator.mediaDevices.enumerateDevices()
        .then((result) => { devices = result; }, () => { devices = null; });
    }
    const unsubscribe = media.subscribe((source, track) => {
      local = { ...local, [source]: track };
      void grant?.setLocalTrack(source, track);
    });
    if (support.kind === "supported") {
      poller = createAdaptivePoller({
        refresh: poll,
        getIntervalMs: () => stage === "waiting" ? 3_000 : null,
        isTerminalError: (cause) => meetingErrorCode(cause) === "expired",
      });
      if (stage === "waiting") poller.nudge();
    }
    window.addEventListener("pagehide", pagehide);
    return () => {
      active = false;
      poller?.destroy();
      window.removeEventListener("pagehide", pagehide);
      pagehide();
      unsubscribe();
      unwatch?.();
    };
  });
</script>

<QuotaToast />

<svelte:head><title>{copy.guestMeeting}</title><meta name="referrer" content="no-referrer" /></svelte:head>

<div class="meeting-page">
  <main lang={localeTag($meetingCatalog.language)} data-refresh-busy={refreshBusyAttribute(stage === "live")} class="meeting-shell" class:narrow={stage === "form" || stage === "waiting" || stage === "finished"}>
    <header class="meeting-head">
      <span class="eyebrow">{copy.pageTitle}</span>
      <WorkspaceLanguagePicker onselect={selectPublicLocale} />
      <h1>{copy.guestMeeting}</h1>
    </header>
    {#if support.kind !== "supported"}
      <Alert variant="warning" role="alert"><CircleAlert />{feedbackCopy.openSystemBrowser}</Alert>
    {:else if stage === "form"}
      <Card.Root>
        <form onsubmit={submit}>
          <PublicTurnstile action={PUBLIC_ACTION.guest} language={$meetingCatalog.language} copy={feedbackCopy.verification} bind:token={turnstileToken} bind:reset={resetTurnstile} />
          <Label>{copy.displayName} <Input class="h-10" bind:value={name} maxlength={80} required /></Label>
          <Label>{copy.accessCode} <Input class="h-10" bind:value={code} inputmode="numeric" maxlength={6} type="password" /></Label>
          <div class="device-check">
            <p role="status">{devices === undefined ? copy.detectingDevices
              : devices === null ? copy.deviceDetectionFailed
              : copy.deviceStatus(devices.some((device) => device.kind === "audioinput") ? copy.deviceDetected : copy.deviceNotDetected, devices.some((device) => device.kind === "videoinput") ? copy.deviceDetected : copy.deviceNotDetected)}</p>
            <div class="actions">
              <Button variant="outline" onclick={() => toggle("microphone")}>{#if local.microphone}<MicOff />{:else}<Mic />{/if}{local.microphone ? copy.stopMicTest : copy.testMic}</Button>
              <Button variant="outline" onclick={() => toggle("camera")}>{#if local.camera}<CameraOff />{:else}<Camera />{/if}{local.camera ? copy.stopCameraTest : copy.testCamera}</Button>
            </div>
            {#if local.camera}<div class="preview"><MediaTrackView track={local.camera} kind="video" mirror /></div>{/if}
          </div>
          <Button size="lg" class="h-10 w-full" disabled={busy || (challengeRequired && !turnstileToken) || devices === undefined} type="submit">{copy.enterWaitingRoom}</Button>
        </form>
      </Card.Root>
    {:else if stage === "waiting"}
      <Card.Root><p class="state waiting" role="status"><span class="pulse" aria-hidden="true"></span>{copy.waitingForHost}</p></Card.Root>
    {:else if stage === "finished"}
      <Card.Root><p class="state" role="status">{copy.sessionEnded}</p></Card.Root>
    {:else if view?.media && view.media.topology !== "mesh" && view.room && view.localJoin}
      {#key activeConnection + ":" + view.media.generation}
        <DailyRecordingMedia state={view.media} ready={!!view.handoffReady} api={dailyMediaApi("guest", view.room.id, view.localJoin, activeConnection)} host={false} leave={() => grant?.leave()} />
      {/key}
    {:else}
      <p class="state live" role="status">{copy.joined}</p>
      <div class="actions toolbar">
        <Button size="lg" variant={local.microphone ? "default" : "outline"} onclick={() => toggle("microphone")}>{#if local.microphone}<Mic />{:else}<MicOff />{/if}{local.microphone ? copy.muteMic : copy.unmuteMic}</Button>
        <Button size="lg" variant={local.camera ? "default" : "outline"} onclick={() => toggle("camera")}>{#if local.camera}<Camera />{:else}<CameraOff />{/if}{local.camera ? copy.turnCameraOff : copy.turnCameraOn}</Button>
        {#if support.canShareScreen}<Button size="lg" variant={local.screen ? "default" : "outline"} onclick={() => toggle("screen")}><MonitorUp />{local.screen ? copy.stopSharing : copy.shareScreen}</Button>{/if}
        <Button size="lg" variant="destructive" class="leave" onclick={() => grant?.leave()}><LogOut />{copy.leaveMeeting}</Button>
      </div>
      <div class="stage">
        {#if local.camera}<div class="tile self"><MediaTrackView track={local.camera} kind="video" mirror /><span>{copy.you}</span></div>{/if}
        {#each view?.peers ?? [] as peer (peer.joinId)}
          <section class="tile" aria-label={copy.remoteParticipant}>
            {#if peer.tracks.camera}<MediaTrackView track={peer.tracks.camera} kind="video" />{/if}
            {#if peer.tracks.screen}<MediaTrackView track={peer.tracks.screen} kind="video" />{/if}
            {#if peer.tracks.microphone}<MediaTrackView track={peer.tracks.microphone} kind="audio" />{/if}
          </section>
        {/each}
      </div>
      {#if view?.peers.some((peer) => peer.chat)}
        <Card.Root class="chat">
          <div class="messages">
            {#each view?.chat ?? [] as message (message.id)}<p class:self={message.self}><strong>{message.self ? copy.you : copy.participant}</strong>{message.text}</p>{/each}
          </div>
          <form class="composer" onsubmit={(event) => { event.preventDefault(); if (grant?.sendChat(chat)) chat = ""; }}>
            <Label class="flex-1">{copy.meetingMessages} <Input bind:value={chat} maxlength={512} /></Label><Button type="submit" class="self-end"><Send />{copy.send}</Button>
          </form>
        </Card.Root>
      {:else}
        {#each view?.chat ?? [] as message (message.id)}<p>{message.self ? copy.you : copy.participant}：{message.text}</p>{/each}
      {/if}
    {/if}
    {#if error}<Alert variant="destructive" role="alert"><CircleAlert />{error}</Alert>{/if}
  </main>
</div>

<JijiSupportWidget catalog={meetingCatalog} />

<style>
  .meeting-page { min-height: 100vh; background: var(--bg); }
  .meeting-shell { width: min(60rem, 100%); margin: 0 auto; padding: 2.5rem 1.25rem 4rem; display: grid; gap: 1rem; }
  .meeting-shell.narrow { width: min(30rem, 100%); padding-top: 10vh; }
  .meeting-shell > :global(*) { min-width: 0; }
  .meeting-head { display: grid; gap: 0.25rem; }
  .eyebrow { color: var(--primary); font-size: var(--fs-xs); font-weight: 650; letter-spacing: 0.06em; }
  h1 { margin: 0; color: var(--text-1); font-size: var(--fs-2xl); font-weight: 700; line-height: 1.25; }
  form { display: grid; gap: 0.9rem; }
  .device-check { display: grid; gap: 0.6rem; padding: 0.85rem; border-radius: var(--radius-control); background: var(--surface); border: 1px solid var(--border); }
  .device-check p { margin: 0; color: var(--text-2); font-size: var(--fs-sm); }
  .preview { overflow: hidden; border-radius: var(--radius-control); background: var(--ink); }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .toolbar :global(.leave) { margin-left: auto; }
  .state { display: flex; align-items: center; gap: 0.5rem; margin: 0; color: var(--text-2); font-size: var(--fs-md); }
  .state.live { color: var(--success); font-weight: 600; }
  .state.waiting { color: var(--text-1); font-weight: 600; }
  .pulse { flex-shrink: 0; width: 0.55rem; height: 0.55rem; border-radius: 50%; background: var(--warning); animation: pulse 1.6s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: 0.35; } }
  .stage { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 0.75rem; }
  .tile { position: relative; display: grid; overflow: hidden; min-height: 9rem; border-radius: var(--radius-card); background: var(--ink); }
  .tile > span { position: absolute; left: 0.5rem; bottom: 0.5rem; padding: 0.1rem 0.5rem; border-radius: var(--radius-pill); background: rgba(0, 0, 0, 0.55); color: #fff; font-size: var(--fs-xs); }
  .messages { display: grid; gap: 0.4rem; max-height: 16rem; overflow-y: auto; }
  .messages p { margin: 0; color: var(--text-1); font-size: var(--fs-md); }
  .messages strong { margin-right: 0.5rem; color: var(--text-3); font-weight: 600; }
  .messages p.self strong { color: var(--primary); }
  .composer { display: flex; gap: 0.5rem; align-items: flex-end; }
  @media (prefers-reduced-motion: reduce) { .pulse { animation: none; } }
  @media (pointer: coarse), (max-width: 640px) {
    .meeting-shell, .meeting-shell.narrow { padding-top: 1.25rem; }
    .toolbar :global([data-slot="button"]) { min-height: 44px; }
    .toolbar :global(.leave) { margin-left: 0; }
  }
</style>
