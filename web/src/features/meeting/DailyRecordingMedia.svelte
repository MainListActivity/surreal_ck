<script lang="ts">
  import { recordingNotice, type RecordingNotice } from "../../lib/meeting/recording-notice";
  import RecordingIndicator from "./RecordingIndicator.svelte";
  import { onDestroy } from "svelte";
  import type { Room, RemoteTrack } from "livekit-client";
  import type { DailyMediaTopology } from "../../lib/meeting/rpc";
  import { meetingErrorCode } from "../../lib/meeting/rpc";
  import type { DailyMediaApi } from "../../lib/meeting/v2";
  import { meetingCatalog } from "../../lib/i18n/meeting";
  let { state: topology, ready, api, host, leave, end }: { state: DailyMediaTopology; ready: boolean; api: DailyMediaApi; host: boolean; leave: () => void; end?: () => void } = $props();
  const copy = $derived($meetingCatalog.messages.privateMeeting);
  const feedback = $derived($meetingCatalog.messages.feedback);
  let room: Room | undefined;
  let notice = $state<RecordingNotice>();
  const stopped = $derived(topology.stopped || notice === "stopped");
  const interrupted = $derived(!stopped && (topology.interrupted || notice === "interrupted"));
  let live = $state(false), busy = $state(false), error = $state(""), mic = $state(false), camera = $state(false), screen = $state(false);
  let writable = $state(false), sound = $state(false);
  let tracks = $state.raw<RemoteTrack[]>([]);
  let destroyed = false, epoch = 0;
  let poll: ReturnType<typeof setInterval> | undefined, expiry: ReturnType<typeof setTimeout> | undefined;
  let renewing = false, renewAt = 0;
  function close() {
    epoch++;
    clearInterval(poll); clearTimeout(expiry);
    const old = room; room = undefined; live = false; tracks = []; mic = camera = screen = writable = false;
    if (old) void old.disconnect(true).catch(() => {});
  }
  onDestroy(() => { destroyed = true; close(); });
  function attach(el: HTMLMediaElement, t: RemoteTrack) { t.attach(el); return { destroy() { t.detach(el); } }; }
  async function enter() {
    if (!ready || busy || destroyed || live || topology.topology !== "sfu") return;
    busy = true; error = ""; const id = ++epoch, gen = topology.generation;
    const valid = () => !destroyed && id === epoch && topology.generation === gen && topology.topology === "sfu";
    const arm = (deadline: number) => { renewAt = Date.now() + Math.max(1000, Math.min(20_000, (deadline - Date.now()) / 2)); clearTimeout(expiry); expiry = setTimeout(() => { if (valid()) { error = copy.sessionUnavailable; close(); } }, Math.max(0, deadline - Date.now())); };
    try {
      const grant = await api.credentials(gen, true);
      if (!valid()) return;
      const { Room, RoomEvent } = await import("livekit-client");
      if (!valid()) return;
      const current = new Room(); room = current;
      const receive = (metadata: string | undefined) => {
        if (valid() && room === current) notice = recordingNotice(metadata) ?? notice;
      };
      current.on(RoomEvent.RoomMetadataChanged, receive);
      const sync = () => { if (valid()) tracks = [...current.remoteParticipants.values()].flatMap(person => [...person.trackPublications.values()].flatMap(p => p.track && !p.isMuted ? [p.track] : [])); };
      current.on(RoomEvent.TrackSubscribed, sync).on(RoomEvent.TrackUnsubscribed, sync).on(RoomEvent.TrackMuted, sync).on(RoomEvent.TrackUnmuted, sync)
        .on(RoomEvent.Disconnected, () => { if (valid()) { error = copy.sessionUnavailable; close(); } });
      arm(grant.leaseExpiresAt);
      await current.connect(grant.url, grant.token);
      receive(current.metadata);
      if (!valid()) { await current.disconnect(true); return; }
      writable = grant.role === "speaker" || grant.role === "host"; live = true; sound = !current.canPlaybackAudio; sync();
      poll = setInterval(async () => {
        if (!valid() || renewing || Date.now() < renewAt) return; renewing = true;
        try { const next = await api.credentials(gen, true); if (valid()) arm(next.leaseExpiresAt); }
        catch (e) { if (valid() && ["denied","not_found","expired","conflict"].includes(meetingErrorCode(e))) { error = copy.sessionUnavailable; close(); } }
        finally { renewing = false; }
      }, 2_000);
    } catch (e) { if (valid()) { error = feedback.rpc[meetingErrorCode(e)]; close(); } }
    finally { if (!destroyed) busy = false; }
  }
  async function run(action: () => Promise<unknown>) {
    if (busy) return; busy = true; error = "";
    try { await action(); } catch (e) { if (!destroyed) error = feedback.rpc[meetingErrorCode(e)]; }
    finally { if (!destroyed) busy = false; }
  }
</script>
<section data-testid="daily-recording-media" aria-live="polite">
  {#if topology.topology === "switching"}
    <p>{copy.dailyRecordingSwitching}</p>
    {#if host}<button disabled={busy} onclick={() => run(() => api.cancel(topology.generation))}>{copy.dailyRecordingCancel}</button>{/if}
  {:else}
    <RecordingIndicator active={topology.recording && !stopped} {interrupted}
      activeLabel={copy.dailyRecordingActive} interruptedLabel={copy.recordingInterrupted} />
    {#if stopped}<p>{copy.recordingStopped}</p>
    {:else if topology.recording && !interrupted && !live}<p>{copy.dailyRecordingDisclosure}</p>{/if}
    {#if !live}
      <button data-testid="daily-recording-consent" disabled={busy || !ready} onclick={enter}>{stopped ? copy.dailyConnectMedia : copy.recordingConsent}</button>
    {:else}
      <p data-testid="daily-sfu-connected">{copy.connected}</p>
      {#each tracks as track (track.sid)}
        {#if track.kind === "audio"}<audio use:attach={track} autoplay></audio>{:else}<video use:attach={track} autoplay playsinline><track kind="captions" /></video>{/if}
      {/each}
      {#if sound}<button onclick={() => run(async () => { await room?.startAudio(); sound = !room?.canPlaybackAudio; })}>{copy.enableSound}</button>{/if}
      {#if writable}
        <button disabled={busy} onclick={() => run(async () => { await room!.localParticipant.setMicrophoneEnabled(!mic); mic = !!room?.localParticipant.isMicrophoneEnabled; })}>{mic ? copy.muteMic : copy.unmuteMic}</button>
        <button disabled={busy} onclick={() => run(async () => { await room!.localParticipant.setCameraEnabled(!camera); camera = !!room?.localParticipant.isCameraEnabled; })}>{camera ? copy.turnCameraOff : copy.turnCameraOn}</button>
        <button disabled={busy} onclick={() => run(async () => { await room!.localParticipant.setScreenShareEnabled(!screen); screen = !!room?.localParticipant.isScreenShareEnabled; })}>{screen ? copy.stopSharing : copy.shareScreen}</button>
      {/if}
    {/if}
    {#if host && !stopped}<button disabled={busy} onclick={() => { if (confirm(copy.confirmStopRecording)) void run(() => api.stop(topology.generation)); }}>{copy.stopRecording}</button>{/if}
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  <button onclick={leave}>{copy.leave}</button>
  {#if host && end}<button onclick={end}>{copy.endMeeting}</button>{/if}
</section>
