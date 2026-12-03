<script lang="ts">
  import JijiSupportWidget from "../../components/JijiSupportWidget.svelte";
  import PublicTurnstile from "../../components/PublicTurnstile.svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Alert } from "$lib/components/ui/alert/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import { Camera, CameraOff, CircleAlert, LogOut, Mic, MicOff, MonitorUp, Send } from "@lucide/svelte";
  import { PUBLIC_ACTION } from "@surreal-ck/shared/public-entry";

  let turnstileToken = $state("");
  let resetTurnstile = $state<() => void>(() => {});
  const challengeRequired = import.meta.env.PROD || !!import.meta.env.VITE_TURNSTILE_SITEKEY;
  import { onMount, untrack } from "svelte";
  import { createAdaptivePoller, isTerminalPollingError, type AdaptivePoller } from "../../lib/meeting/adaptive-poller";
  import { checkMeetingSupport, OPEN_IN_SYSTEM_BROWSER, readMeetingSupportEnv } from "../../lib/meeting/browser-support";
  import { MeetingController, type MeetingView } from "../../lib/meeting/controller";
  import { BrowserMeetingEdge } from "../../lib/meeting/edge";
  import { DEVICE_ERROR_MESSAGES, LocalMedia } from "../../lib/meeting/local-media";
  import { meetingErrorCode, randomMeetingId } from "../../lib/meeting/rpc";
  import type { MeetingSource } from "../../lib/meeting/sdp";
  import { connectGuest, createMeetingV2Rpc, fetchGuestIce, meetingV2Request } from "../../lib/meeting/v2";
  import MediaTrackView from "./MediaTrackView.svelte";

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
      error = issue ? DEVICE_ERROR_MESSAGES[issue] : "";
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
      error = meetingErrorCode(cause) === "rate_limited" ? "尝试过于频繁，请稍后再试" : "访客链接或访问码无效";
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
      const controller = new MeetingController({
        rpc: createMeetingV2Rpc("guest", connection),
        fetchIce: () => fetchGuestIce(connection),
        createEdge: (options) => new BrowserMeetingEdge(options),
        localTrack: (source) => media.track(source),
        randomId: randomMeetingId,
        authorizationLeaseMs: 2400,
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

<svelte:head><title>访客会议</title><meta name="referrer" content="no-referrer" /></svelte:head>

<div class="meeting-page">
  <main class="meeting-shell" class:narrow={stage === "form" || stage === "waiting" || stage === "finished"}>
    <header class="meeting-head">
      <span class="eyebrow">吉吉 · 访客入会</span>
      <h1>访客会议</h1>
    </header>
    {#if support.kind !== "supported"}
      <Alert variant="warning" role="alert"><CircleAlert />{OPEN_IN_SYSTEM_BROWSER}</Alert>
    {:else if stage === "form"}
      <Card.Root>
        <form onsubmit={submit}>
          <PublicTurnstile action={PUBLIC_ACTION.guest} bind:token={turnstileToken} bind:reset={resetTurnstile} />
          <Label>展示名称 <Input class="h-10" bind:value={name} maxlength={80} required /></Label>
          <Label>访问码（如主持人已设置） <Input class="h-10" bind:value={code} inputmode="numeric" maxlength={6} type="password" /></Label>
          <div class="device-check">
            <p role="status">{devices === undefined ? "正在检测麦克风和摄像头…"
              : devices === null ? "无法检测设备，仍可关闭设备参会"
              : `麦克风：${devices.some((device) => device.kind === "audioinput") ? "已检测" : "未检测到"} · 摄像头：${devices.some((device) => device.kind === "videoinput") ? "已检测" : "未检测到"}`}</p>
            <div class="actions">
              <Button variant="outline" onclick={() => toggle("microphone")}>{#if local.microphone}<MicOff />{:else}<Mic />{/if}{local.microphone ? "停止麦克风测试" : "测试麦克风"}</Button>
              <Button variant="outline" onclick={() => toggle("camera")}>{#if local.camera}<CameraOff />{:else}<Camera />{/if}{local.camera ? "停止摄像头测试" : "测试摄像头"}</Button>
            </div>
            {#if local.camera}<div class="preview"><MediaTrackView track={local.camera} kind="video" mirror /></div>{/if}
          </div>
          <Button size="lg" class="h-10 w-full" disabled={busy || (challengeRequired && !turnstileToken) || devices === undefined} type="submit">进入等候室</Button>
        </form>
      </Card.Root>
    {:else if stage === "waiting"}
      <Card.Root><p class="state waiting" role="status"><span class="pulse" aria-hidden="true"></span>正在等候主持人放行。放行前不会接收会议内容。</p></Card.Root>
    {:else if stage === "finished"}
      <Card.Root><p class="state" role="status">访客会话已结束。如需加入，请联系会议主持人。</p></Card.Root>
    {:else}
      <p class="state live" role="status">已加入会议</p>
      <div class="actions toolbar">
        <Button size="lg" variant={local.microphone ? "default" : "outline"} onclick={() => toggle("microphone")}>{#if local.microphone}<Mic />{:else}<MicOff />{/if}{local.microphone ? "关闭麦克风" : "开启麦克风"}</Button>
        <Button size="lg" variant={local.camera ? "default" : "outline"} onclick={() => toggle("camera")}>{#if local.camera}<Camera />{:else}<CameraOff />{/if}{local.camera ? "关闭摄像头" : "开启摄像头"}</Button>
        {#if support.canShareScreen}<Button size="lg" variant={local.screen ? "default" : "outline"} onclick={() => toggle("screen")}><MonitorUp />{local.screen ? "停止共享" : "共享屏幕"}</Button>{/if}
        <Button size="lg" variant="destructive" class="leave" onclick={() => grant?.leave()}><LogOut />离开会议</Button>
      </div>
      <div class="stage">
        {#if local.camera}<div class="tile self"><MediaTrackView track={local.camera} kind="video" mirror /><span>我</span></div>{/if}
        {#each view?.peers ?? [] as peer (peer.joinId)}
          <section class="tile" aria-label="远端参会者">
            {#if peer.tracks.camera}<MediaTrackView track={peer.tracks.camera} kind="video" />{/if}
            {#if peer.tracks.screen}<MediaTrackView track={peer.tracks.screen} kind="video" />{/if}
            {#if peer.tracks.microphone}<MediaTrackView track={peer.tracks.microphone} kind="audio" />{/if}
          </section>
        {/each}
      </div>
      {#if view?.peers.some((peer) => peer.chat)}
        <Card.Root class="chat">
          <div class="messages">
            {#each view?.chat ?? [] as message (message.id)}<p class:self={message.self}><strong>{message.self ? "我" : "参会者"}</strong>{message.text}</p>{/each}
          </div>
          <form class="composer" onsubmit={(event) => { event.preventDefault(); if (grant?.sendChat(chat)) chat = ""; }}>
            <Label class="flex-1">会中消息 <Input bind:value={chat} maxlength={512} /></Label><Button type="submit" class="self-end"><Send />发送</Button>
          </form>
        </Card.Root>
      {:else}
        {#each view?.chat ?? [] as message (message.id)}<p>{message.self ? "我" : "参会者"}：{message.text}</p>{/each}
      {/if}
    {/if}
    {#if error}<Alert variant="destructive" role="alert"><CircleAlert />{error}</Alert>{/if}
  </main>
</div>

<JijiSupportWidget />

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
