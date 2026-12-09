/**
 * Isolated browser acceptance: actual GuestMeetingScreen, product V2/SFU routes,
 * rootless LiveKit + Track Egress, and synthetic oscillator/canvas. Credentials
 * and tokens remain inside the temporary fixture; only sanitized evidence is logged.
 */
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono, type MiddlewareHandler } from "hono";
import { EgressClient, EgressStatus, RoomServiceClient } from "livekit-server-sdk";
import type { AppBindings } from "../src/hono-types";
import { MeetingTrackRecording } from "../src/meeting/evidence-recording";
import { PrivateMeetingSfu } from "../src/meeting/sfu";
import { handleError } from "../src/middleware/error";
import { createMeetingV2Routes } from "../src/routes/meeting-v2";
import { MeetingV2, type MeetingRoomState, type MeetingStore } from "../src/routes/meeting-v2-state";
import { createMeetingSfuRoutes } from "../src/routes/meeting-sfu";
import { websocket } from "../src/websocket";

const baseline = process.argv.includes("--mesh-baseline");
const audioOnly = process.argv.includes("--audio-only");
const lateAdmission = process.argv.includes("--late-admission");
const guestName = lateAdmission ? "晚入访客北辰" : "访客晨星";
const testTone = lateAdmission ? 887 : 733;
const origin = "http://localhost:27991";
const localApi = "http://127.0.0.1:27990";
const endpoint = "http://127.0.0.1:27880";
const spool = process.env.ASTRA1_SPOOL;
const chrome = process.env.ASTRA1_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!spool) throw new Error("Set ASTRA1_SPOOL to the mounted temporary spool.");
const key = "astra1Fixture";
const secret = "astra1-synthetic-local-testing-no-prod-use";
const room = crypto.randomUUID().replaceAll("-", "").repeat(2);
const db = "ws_0123456789ab";
const events: { kind: string; at: number; payload: Record<string, unknown> }[] = [];
const requests: { actor: string; op: string; status: number; at: number }[] = [];
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}
function proof(event: string, details?: unknown) {
  console.log(JSON.stringify({ event, ...(details == null ? {} : { details }) }));
}
async function waitFor<T>(description: string, get: () => T | Promise<T>, timeout = 15_000) {
  const end = Date.now() + timeout;
  do {
    const result = await get();
    if (result) return result;
    await Bun.sleep(150);
  } while (Date.now() < end);
  throw new Error(description);
}
class MemoryMeetingStore implements MeetingStore {
  row: { revision: number; state: MeetingRoomState } | null = null;
  async read() { return structuredClone(this.row); }
  async write(_db: string, _id: string, revision: number | null, state: MeetingRoomState) {
    if (revision !== (this.row?.revision ?? null)) return false;
    this.row = { revision: (revision ?? -1) + 1, state: structuredClone(state) };
    return true;
  }
}

const egress = new EgressClient(endpoint, key, secret);
const lk = new RoomServiceClient(endpoint, key, secret);
const recording = new MeetingTrackRecording(spool, egress);
const sfu = new PrivateMeetingSfu({ privateUrl: endpoint, signalUrl: origin, key, secret, maxSeats: 8 }, undefined,
  Date.now, (room, track, audio, at) => recording.start(room, track, audio, at),
  async (_workspace, id) => {
    await recording.ready();
    return {
      ready: () => recording.ready(),
      append: async (_id, kind, at, payload) => { events.push({ kind, at, payload }); },
      close: async () => {},
      canStop: () => recording.canStop(id),
      stop: () => recording.stop(id),
      resume() {},
    };
  });
const scope = {
  async resolveCollaborationScope() { return { kind: "participant" as const, scope: { db, ac: "participant" as const } }; },
  async hasCurrentAdminScope() { return false; },
};
const requireUser: () => MiddlewareHandler<AppBindings> = () => async (c, next) => {
  if (c.req.header("authorization") !== "Bearer fixture-host") return c.text("Unauthorized", 401);
  c.set("user", { subject: "fixture-host", rawToken: "fixture-host", email: "host@example.test", raw: { db, ac: "participant", name: "夹具主持", exp: Math.floor(Date.now()/1000)+600 } });
  await next();
};
const store = new MemoryMeetingStore();
// The Reflect call keeps baseline source runnable before merging the optional media driver.
const meeting: MeetingV2 = Reflect.construct(MeetingV2, [store, "isolated-v2-fixture", Date.now, sfu]);
const app = new Hono<AppBindings>();
app.onError(handleError);
app.use("/api/meeting/v2/*", async (c, next) => {
  const input = await c.req.raw.clone().json() as { op: string };
  requests.push({ actor: c.req.header("x-fixture-negative") === "1" ? "negative"
    : c.req.path.endsWith("/member") ? "host" : "guest", op: input.op, status: 0, at: Date.now() });
  const entry = requests.at(-1)!;
  await next();
  entry.status = c.res.status;
});
app.route("/", createMeetingV2Routes({ service: meeting, origin, sourceIp: () => "192.0.2.10", checkActivity: async () => true,
  workspaceScope: scope, requireUser }));
app.route("/", createMeetingSfuRoutes({
  service: sfu, workspaceScope: scope,
  config: { NODE_ENV: "test", MEETING_SFU_PRIVATE_URL: endpoint, MEETING_SFU_SIGNAL_URL: origin,
    MEETING_SFU_APP_ORIGIN: origin, MEETING_SFU_KEY: key, MEETING_SFU_SECRET: secret, MEETING_SFU_MAX_SEATS: 8 },
}));
const http = Bun.serve({ hostname: "127.0.0.1", port: 27990, fetch: app.fetch, websocket });
const directory = await mkdtemp(join(tmpdir(), "astra1-chrome-"));
const browsers: ReturnType<typeof Bun.spawn>[] = [];
const debuggers: WebSocket[] = [];
let hostKeepalive: ReturnType<typeof setInterval> | undefined;
async function route(kind: string, op: string, data: Record<string, unknown> = {}, cookie?: string) {
  const member = kind === "member";
  const response = await fetch(localApi + "/api/meeting/v2/" + kind, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...(member ? { authorization: "Bearer fixture-host" } : {}),
      ...(cookie ? { cookie, "x-fixture-negative": "1" } : {}) },
    body: JSON.stringify({ op, ...(member ? { room, join_id: room } : {}), ...data }),
  });
  return { status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
}
async function openGuest(profile: string, token: string, name: string, tone: number, colors = ["#ee00dd", "#22ee00"]) {
  const browser = Bun.spawn([chrome, "--headless", "--disable-background-networking", "--disable-background-timer-throttling",
    "--autoplay-policy=no-user-gesture-required", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "about:blank"],
  { stdout: "ignore", stderr: "ignore" });
  browsers.push(browser);
  const port = await waitFor("Chrome DevTools did not start", async () => Number((await Bun.file(join(profile, "DevToolsActivePort")).text().catch(() => "")).split("\n")[0]));
  const info = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
  const ws = new WebSocket(info.find((item) => item.type === "page")!.webSocketDebuggerUrl);
  debuggers.push(ws);
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject; });
  let next = 0;
  const cdp = <T>(method: string, params: Record<string, unknown>) => new Promise<T>((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => { ws.removeEventListener("message", listener); reject(new Error(method + " timeout")); }, 25_000);
    const listener = (message: MessageEvent) => {
      const data = JSON.parse(String(message.data));
      if (data.id !== id) return;
      ws.removeEventListener("message", listener);
      clearTimeout(timer);
      if (data.error || data.result.exceptionDetails) reject(new Error(JSON.stringify(data.error ?? data.result.exceptionDetails)));
      else resolve(data.result as T);
    };
    ws.addEventListener("message", listener);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async <T>(expression: string) => (await cdp<{ result: { value: T } }>("Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true })).result.value;
  await cdp("Page.enable", {});
  const init = `(() => {
    window.fixturePeers = [];
    window.fixtureCapture = [];
    window.fixtureRequest = [];
    const NativePeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeer {
      constructor(...args) { super(...args); window.fixturePeers.push(this); }
    };
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === "string" && input.startsWith("/api/meeting/v2/") && init?.body) {
        const fields = JSON.parse(String(init.body));
        window.fixtureRequest.push({kind:input.split("/").at(-1), op:fields.op, consent:fields.consent, deliberateNegative:init.headers?.["x-fixture-negative"]==="1", at:Date.now()});
        if (input.endsWith("/member")) init = {...init,headers:{...init.headers,Authorization:"Bearer fixture-host"}};
      }
      const pending = originalFetch(input,init);
      if (typeof input === "string" && input.endsWith("/guest") && init?.body && JSON.parse(String(init.body)).op === "connect") {
        return pending.then(async (response) => { if(response.ok) window.fixtureJoin = (await response.clone().json()).connection; return response; });
      }
      return pending;
    };
    window.fixtureAudio = async (frequency) => {
      const context = new AudioContext();
      await context.resume();
      const tone = new OscillatorNode(context,{frequency});
      const level = context.createGain(); level.gain.value=.35;
      const sink = context.createMediaStreamDestination();
      tone.connect(level); level.connect(sink); tone.start();
      return sink.stream;
    };
    navigator.mediaDevices.getUserMedia = async (options) => {
      window.fixtureCapture.push({audio:!!options.audio,video:!!options.video,at:Date.now()});
      if (options.audio) return window.fixtureAudio(${tone});
      const canvas = document.createElement("canvas"); canvas.width=320; canvas.height=180;
      const ctx = canvas.getContext("2d");
      let frame = 0;
      setInterval(() => { ctx.fillStyle=frame++%2 ? ${JSON.stringify(colors[0])} : ${JSON.stringify(colors[1])}; ctx.fillRect(0,0,320,180); }, 100);
      return canvas.captureStream(15);
    };
  })()`;
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: init });
  const guestUrl = `${origin}/meeting/guest?lang=zh-CN#${token}`;
  for (let trial = 0; ; trial++) {
    await cdp("Page.navigate", { url: guestUrl });
    try {
      await waitFor("Guest form not ready", () => evaluate<boolean>('!!document.querySelector("form button[type=submit]:not(:disabled)")'), 8_000);
      break;
    } catch (error) {
      if (trial >= 2) throw error;
      await cdp("Page.navigate", { url: "about:blank" });
    }
  }
  if (!await evaluate<boolean>('typeof window.fixtureAudio === "function"')) await evaluate(init);
  await evaluate(`(() => { const f = document.querySelector("form"); const values=[${JSON.stringify(name)},"012345"];
    [...f.querySelectorAll("input")].slice(0,2).forEach((el,i) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,values[i]);
      el.dispatchEvent(new Event("input",{bubbles:true}));
    }); f.querySelector("button[type=submit]").click(); })()`);
  return evaluate;
}
async function main() {
  const made = await route("member", "create", { nonce: room });
  check(made.status === 200, "host creation failed");
  // Bringing up a fresh dev browser can outlast the initial Mesh lease.
  hostKeepalive = setInterval(() => { void route("member", "renew").catch(() => undefined); }, 1500);
  const issued = await route("member", "guest_host", { action: "rotate", code: "012345" });
  check(issued.status === 200, "host guest-link issue failed");
  let evaluate = await openGuest(join(directory, "early"), issued.body.token, "访客晨星", 733);
  const pending = await waitFor("no pending guest", async () => (await route("member", "guest_host", { action: "status" })).body.guests?.[0]);
  const approved = await route("member", "guest_host", { action: "admit", id: pending.id });
  check(approved.status === 200, "admission failed");
  await waitFor("guest did not join the live view", () => evaluate<boolean>('!!document.querySelector(".state.live")'));
  await evaluate(`(async () => {
    const [{MeetingController},{BrowserMeetingEdge},{createMeetingV2Rpc,dailyMediaApi},{randomMeetingId}] = await Promise.all(
      ["controller","edge","v2","rpc"].map((f)=>import("/src/lib/meeting/"+f+".ts")));
    const mic = (await fixtureAudio(518)).getAudioTracks()[0];
    window.fixtureHost = new MeetingController({rpc:createMeetingV2Rpc("member"),fetchIce:async()=>({direct:[],relay:[],expiresAtMs:Date.now()+60000}),createEdge:o=>new BrowserMeetingEdge(o),localTrack:s=>s==="microphone"?mic:null,randomId:randomMeetingId,releaseForHandoff:async()=>mic.stop(),acknowledgeHandoff:dailyMediaApi?(room,join,gen)=>dailyMediaApi("member",room,join).ack(gen):undefined});
    await fixtureHost.attach(${JSON.stringify(made.body)}, Date.now());
  })()`);
  clearInterval(hostKeepalive);
  await waitFor("actual old Mesh audio did not arrive", () => evaluate<boolean>(`[...document.querySelectorAll(".tile audio")].some(a=>a.srcObject?.getAudioTracks().some(t=>t.readyState==="live"&&!t.muted))
    && fixturePeers.filter(p=>p.connectionState==="connected").length===2`), 25_000);
  proof("mesh_guest_receives_live_audio_before_recording", { realPeerConnections: 2 });
  const promotion = await route("member", "promote_recording");
  if (baseline) {
    check(promotion.status >= 400, "baseline unexpectedly implements promotion");
    proof("baseline_same_admitted_guest_cannot_promote", { http: promotion.status });
    return;
  }
  check(promotion.status === 200, "recording promotion failed: " + promotion.status + JSON.stringify(promotion.body));
  await waitFor("recording notice did not appear", () => evaluate<boolean>('!!document.querySelector("[data-testid=daily-recording-consent]:not(:disabled)")'));
  const notice = await evaluate<{ text: string; credentials: number; capture: number; allMeshClosed: boolean }>(`({
    text:document.querySelector("[data-testid=daily-recording-media]").innerText,
    credentials:fixtureRequest.filter(x=>x.op==="media_credentials"&&!x.deliberateNegative).length,
    capture:fixtureCapture.length,allMeshClosed:fixturePeers.every(p=>p.connectionState==="closed")})`);
  check(notice.text.includes("本场正在录制") && notice.credentials === 0 && notice.capture === 0 && notice.allMeshClosed, "privacy ordering failed " + JSON.stringify(notice));
  proof("guest_notice_before_credentials_or_capture_and_mesh_closed", notice);
  const generation = promotion.body.generation;

  check(requests.some((r) => r.actor === "host" && r.op === "media_ack" && r.status === 200), "real host controller did not ACK");
  check(requests.some((r) => r.actor === "guest" && r.op === "media_ack" && r.status === 200), "real guest controller did not ACK");
  const stale = await route("member", "poll_offers");
  check(stale.status >= 400, "old Mesh signaling remained authorized");
  proof("old_mesh_signaling_denied", { http: stale.status });
  await waitFor("topology did not reach SFU", async () => (await route("member", "media_topology")).body.topology === "sfu");
  const denial = await evaluate<{ status: number; code: string }>(`(async () => {
    const connected = await fetch("/api/meeting/v2/guest",{method:"POST",headers:{"Content-Type":"application/json","x-fixture-negative":"1"},body:JSON.stringify({op:"media_credentials",generation:${JSON.stringify(generation)},connection:window.fixtureJoin})});
    return {status:connected.status,code:(await connected.json()).error?.code};
  })()`);
  proof("admitted_guest_without_consent_denied_credentials", denial);
  check(denial.status === 403 && denial.code === "meeting-recording-consent-required", "no-consent credential unexpectedly passed");
  const oldIce = await evaluate<number>(`(async () => (await fetch("/api/meeting/v2/guest",{method:"POST",headers:{"Content-Type":"application/json","x-fixture-negative":"1"},body:JSON.stringify({op:"ice",connection:window.fixtureJoin})})).status)()`);
  check(oldIce === 409, "old Mesh ICE remained authorized");
  proof("old_mesh_ice_denied", { http: oldIce });
  if (lateAdmission) {
    evaluate = await openGuest(join(directory, "late"), issued.body.token, guestName, testTone, ["#eeaa00", "#0055ee"]);
    const late = await waitFor("late guest did not enter the waiting room", async () => {
      const status = await route("member", "guest_host", { action: "status" });
      return status.body.guests?.find((g: { id: string }) => g.id !== pending.id);
    });
    await waitFor("late guest UI did not enter waiting", () => evaluate<boolean>('!!document.querySelector(".state.waiting")'));
    const waiting = await evaluate<{ creds: number; capture: number; peers: number; denial: number }>(`(async () => {
      const result = {creds:fixtureRequest.filter(x=>x.op==="media_credentials"&&!x.deliberateNegative).length,capture:fixtureCapture.length,peers:fixturePeers.length};
      const r=await fetch("/api/meeting/v2/guest",{method:"POST",headers:{"Content-Type":"application/json","x-fixture-negative":"1"},body:JSON.stringify({op:"media_credentials",generation:${JSON.stringify(generation)},consent:true})});
      return {...result,denial:r.status};
    })()`);
    check(waiting.creds === 0 && waiting.capture === 0 && waiting.peers === 0 && waiting.denial === 403, "late waiting guest minted media or credentials");
    proof("late_guest_waiting_has_no_media_and_cannot_request_credentials", waiting);
    const admit = await route("member", "guest_host", { action: "admit", id: late.id });
    check(admit.status === 200, "late guest could not be admitted");
    await waitFor("late guest recording notice did not appear", () => evaluate<boolean>('!!document.querySelector("[data-testid=daily-recording-consent]:not(:disabled)")'));
    const beforeConsent = await evaluate<{ text: string; credentials: number; capture: number; peers: number; connected: boolean }>(`({
      text:document.querySelector("[data-testid=daily-recording-media]").innerText,
      credentials:fixtureRequest.filter(x=>x.op==="media_credentials"&&!x.deliberateNegative).length,capture:fixtureCapture.length,
      peers:fixturePeers.length,connected:typeof fixtureJoin==="string"})`);
    check(beforeConsent.text.includes("本场正在录制") && beforeConsent.credentials === 0 && beforeConsent.capture === 0 &&
      beforeConsent.peers === 0 && beforeConsent.connected, "late guest had a media action before notice");
    proof("late_admitted_guest_notice_before_implicit_credentials_or_capture", beforeConsent);
    const noConsent = await evaluate<{ status: number; code: string }>(`(async () => {
      const r=await fetch("/api/meeting/v2/guest",{method:"POST",headers:{"Content-Type":"application/json","x-fixture-negative":"1"},body:JSON.stringify({op:"media_credentials",generation:${JSON.stringify(generation)},connection:fixtureJoin})});
      return {status:r.status,code:(await r.json()).error?.code};
    })()`);
    check(noConsent.status === 403 && noConsent.code === "meeting-recording-consent-required", "late admitted guest without notice consent was not denied");
    const topology = await route("member", "media_topology");
    check(topology.body.topology === "sfu" && topology.body.recording === true && topology.body.generation === generation, "late admission changed recording generation");
    proof("late_admitted_guest_without_consent_denied_same_sfu_generation", { ...noConsent, generation });
  }
  await evaluate('document.querySelector("[data-testid=daily-recording-consent]").click()');
  await waitFor("guest SFU never connected", () => evaluate<boolean>('!!document.querySelector("[data-testid=daily-sfu-connected]")'), 30_000);
  await evaluate(`[...document.querySelectorAll("[data-testid=daily-recording-media] button")].find((b)=>/开启麦克风|打开麦克风|unmute/i.test(b.textContent)).click()`);
  await waitFor("synthetic guest mic capture did not start", () => evaluate<boolean>("fixtureCapture.some(x=>x.audio)"));
  const track = await waitFor("signed LiveKit webhook did not attribute guest track", () => events.find((e) =>
    e.kind === "track-published" && e.payload.name === guestName && e.payload.source === 2), 30_000);
  let video;
  if (!audioOnly) {
    await waitFor("camera button still busy", () => evaluate<boolean>(`(() => {const button=[...document.querySelectorAll("[data-testid=daily-recording-media] button")].find((b)=>/开启摄像头|打开摄像头|camera on/i.test(b.textContent) && !b.disabled); if(button) button.click(); return fixtureCapture.some(x=>x.video)||!!button;})()`));
    video = await waitFor("signed LiveKit webhook did not attribute guest video track", () => events.find((e) =>
      e.kind === "track-published" && e.payload.name === guestName && e.payload.source === 1), 30_000);
  }
  const sfuRoom = await waitFor("SFU room not present", async () => {
    for (const r of await lk.listRooms()) {
      if ((await lk.listParticipants(r.name)).some((p) => p.tracks.some(({ sid }) => sid === track.payload.track))) return r.name;
    }
  });
  const job = (sid = track.payload.track) => egress.listEgress({ roomName: sfuRoom }).then((jobs) => jobs.find(({ request }) =>
    request.case === "track" && request.value.trackId === sid));
  await waitFor("Audio Track Egress never became active", async () => (await job())?.status === EgressStatus.EGRESS_ACTIVE, 30_000);
  if (video) await waitFor("Video Track Egress never became active", async () => (await job(video.payload.track))?.status === EgressStatus.EGRESS_ACTIVE, 30_000);
  await Bun.sleep(3500);
  const stop = await route("member", "stop_recording", { generation });
  check(stop.status === 200, "host stop recording failed " + stop.status + JSON.stringify(stop.body));
  const complete = await waitFor("Track Egress never completed", async () => {
    const current = await job();
    return current?.status === EgressStatus.EGRESS_COMPLETE ? current : null;
  }, 35_000);
  const videoComplete = video && await waitFor("Video Track Egress never completed", async () => {
    const current = await job(video!.payload.track);
    return current?.status === EgressStatus.EGRESS_COMPLETE ? current : null;
  }, 35_000);
  const mediaFiles = await readdir(join(spool, sfuRoom));
  const file = mediaFiles.find((name) => name.startsWith(String(track.payload.track)) && name.endsWith(".ogg"));
  check(file, "guest track Ogg missing");
  const artifact = join(spool, sfuRoom, file);
  const ffprobe = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,codec_type:format=duration",
    "-of", "json", artifact]);
  check(ffprobe.exitCode === 0, "guest track failed ffprobe");
  const wav = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", artifact, "-f", "f32le", "-ac", "1", "-ar", "16000", "pipe:1"]);
  check(wav.exitCode === 0, "guest track failed decoder");
  const pcm = new Float32Array(wav.stdout.buffer, wav.stdout.byteOffset, wav.stdout.byteLength / 4);
  let frequencyEnergy = 0;
  let sine = 0, cosine = 0;
  for (let index = 0; index < pcm.length; index++) {
    frequencyEnergy += pcm[index]! ** 2;
    sine += pcm[index]! * Math.sin(2 * Math.PI * testTone * index / 16000);
    cosine += pcm[index]! * Math.cos(2 * Math.PI * testTone * index / 16000);
  }
  const correlation = 2 * (sine ** 2 + cosine ** 2) / (frequencyEnergy * pcm.length);
  check(pcm.length >= 16000 && correlation > 0.45, "decoded audio did not contain expected fixture tone");
  proof("guest_recorded_track_decoded_and_named", { guest: track.payload.name, track: track.payload.track,
    egress: complete.egressId, size: (await stat(artifact)).size, pcmSamples: pcm.length, frequencyEnergy: correlation, hz: testTone,
    sha256: await Bun.file(artifact).arrayBuffer().then((bytes) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")),
    probe: JSON.parse(ffprobe.stdout.toString()) });
  if (video && videoComplete) {
    const videoName = mediaFiles.find((name) => name.startsWith(String(video.payload.track)) && /\.(?:ivf|mp4|webm)$/u.test(name));
    check(videoName, "guest video file missing " + mediaFiles.join(","));
    const videoPath = join(spool, sfuRoom, videoName);
    const probe = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,codec_type,width,height:format=duration", "-of", "json", videoPath]);
    const pixel = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", videoPath, "-an", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
    check(probe.exitCode === 0 && pixel.exitCode === 0, "guest video failed to decode");
    let lime = 0, magenta = 0;
    for (let i = 0; i < pixel.stdout.length; i += 3) {
      const [r,g,b] = [pixel.stdout[i]!,pixel.stdout[i+1]!,pixel.stdout[i+2]!];
      if (lateAdmission ? (r > 140 && g > 85 && b < 110) : (g > 150 && r < 110 && b < 100)) lime++;
      if (lateAdmission ? (r < 100 && g < 135 && b > 130) : (r > 120 && g < 110 && b > 120)) magenta++;
    }
    check(lime > 0 && magenta > 0, "decoded video did not contain both synthetic colors");
    proof("guest_recorded_video_decoded_and_named", { guest: video.payload.name, track: video.payload.track, egress: videoComplete.egressId,
      size: (await stat(videoPath)).size, colorAFrames: lime, colorBFrames: magenta, colors: lateAdmission ? ["amber", "blue"] : ["lime", "magenta"],
      sha256: await Bun.file(videoPath).arrayBuffer().then((bytes) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")),
      probe: JSON.parse(probe.stdout.toString()) });
  }
}
try {
  await main();
} finally {
  clearInterval(hostKeepalive);
  for (const socket of debuggers) socket.close();
  for (const process of browsers) process.kill();
  await Promise.all(browsers.map((process) => process.exited));
  await route("member", "end").catch(() => undefined);
  sfu.close();
  http.stop(true);
  await rm(directory, { recursive: true, force: true });
}
