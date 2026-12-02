import { expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { ParticipantInfo, Room } from "@livekit/protocol";
import { meetingTranscribeRouterFromEnv } from "../routes/meeting-sfu";
import { PrivateMeetingSfu } from "./sfu";
import {
  googleProvider, openAiProvider, parseServiceAccount, serviceAccountToken, upsampleTo24k,
  type ProviderFailure, type ProviderSession, type SocketLike, type TranscribeEvents, type TranscribeProvider,
} from "./transcribe-providers";
import { ProviderHealth, SpeakerStream } from "./transcribe-stream";
import { cleanTranscriptText, RoomTranscript } from "./transcription";

class FakeSocket implements SocketLike {
  readyState = 0;
  binaryType = "";
  sent: Record<string, unknown>[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close() { this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

function recorder() {
  const seen = { partial: [] as string[], final: [] as string[], fail: [] as ProviderFailure[] };
  const events: TranscribeEvents = {
    partial: (text) => seen.partial.push(text),
    final: (text) => seen.final.push(text),
    fail: (failure) => seen.fail.push(failure),
  };
  return { seen, events };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("清理模型输出里的占位与引号", () => {
  expect(cleanTranscriptText(" “各位债权人好。” ")).toBe("各位债权人好。");
  expect(cleanTranscriptText("（无人声）")).toBe("");
  expect(cleanTranscriptText("案件的债 权 审定进 度，请 各位 review PR 386")).toBe("案件的债权审定进度，请各位 review PR 386");
  expect(cleanTranscriptText("```\n现在开始表决\n```")).toBe("现在开始表决");
  expect(cleanTranscriptText(42)).toBe("");
});

test("房间文字只保留最近若干段，实时文字按发言人覆盖与清除", () => {
  const transcript = new RoomTranscript();
  for (let index = 0; index < 2_005; index++) transcript.append("甲", `第${index}段`, index, "PA_1");
  expect(transcript.latest).toBe(2_005);
  expect(transcript.after(0)).toHaveLength(2_000);
  expect(transcript.after(2_003)).toEqual([
    { seq: 2_004, speaker: "甲", text: "第2003段", at: 2_003, speakerId: "PA_1" },
    { seq: 2_005, speaker: "甲", text: "第2004段", at: 2_004, speakerId: "PA_1" },
  ]);
  transcript.setLive("PA_1", "甲", "各位", 10);
  transcript.setLive("PA_1", "甲", "各位债权人", 20);
  transcript.setLive("PA_2", "乙", "好", 15);
  expect(transcript.liveText()).toEqual([{ speaker: "甲", text: "各位债权人", at: 10 }, { speaker: "乙", text: "好", at: 15 }]);
  transcript.setLive("PA_1", "甲", "", 30);
  expect(transcript.liveText().map((item) => item.speaker)).toEqual(["乙"]);
});

test("只为配了凭据的提供方组装路由，按配置顺序排列", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sa = JSON.stringify({
    client_email: "svc@p.iam.gserviceaccount.com", project_id: "p", private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  const base = {
    MEETING_TRANSCRIBE_PROVIDERS: "google,openai", MEETING_TRANSCRIBE_LANGUAGE: "zh-CN", MEETING_OPENAI_API_KEY: undefined,
    MEETING_OPENAI_TRANSCRIBE_MODEL: "gpt-live-transcribe", MEETING_GOOGLE_SA_JSON: undefined, MEETING_GOOGLE_LOCATION: "global",
    MEETING_GOOGLE_TRANSCRIBE_MODEL: "gemini-3.5-transcribe-live",
  };
  expect(meetingTranscribeRouterFromEnv(base)).toBeUndefined();
  expect(meetingTranscribeRouterFromEnv({ ...base, MEETING_GOOGLE_SA_JSON: "{not json" })).toBeUndefined();
  expect(meetingTranscribeRouterFromEnv({ ...base, MEETING_OPENAI_API_KEY: "k" })?.providers.map((item) => item.name)).toEqual(["openai"]);
  expect(meetingTranscribeRouterFromEnv({ ...base, MEETING_OPENAI_API_KEY: "k", MEETING_GOOGLE_SA_JSON: sa })?.providers
    .map((item) => item.name)).toEqual(["google", "openai"]);
  expect(meetingTranscribeRouterFromEnv({ ...base, MEETING_TRANSCRIBE_PROVIDERS: "openai,google", MEETING_OPENAI_API_KEY: "k",
    MEETING_GOOGLE_SA_JSON: sa })?.providers.map((item) => item.name)).toEqual(["openai", "google"]);
});

test("OpenAI 转写会话：会话配置、24kHz 音频、句末 commit、增量与定稿、额度错误长冷却", () => {
  let socket!: FakeSocket;
  const provider = openAiProvider({ apiKey: "sk-test", model: "gpt-live-transcribe", language: "zh-CN" },
    (url, headers) => (socket = new FakeSocket(url, headers)));
  const { seen, events } = recorder();
  const session = provider.open(events);
  session.append(new Int16Array(1_600));
  expect(socket.url).toBe("wss://api.openai.com/v1/realtime?intent=transcription");
  expect(socket.headers.Authorization).toBe("Bearer sk-test");
  expect(socket.sent).toHaveLength(0);
  socket.open();
  expect(socket.sent[0]).toMatchObject({
    type: "session.update",
    session: { type: "transcription", audio: { input: {
      format: { type: "audio/pcm", rate: 24_000 }, transcription: { model: "gpt-live-transcribe", languages: ["zh-cn"] }, turn_detection: null,
    } } },
  });
  const append = socket.sent[1] as { type: string; audio: string };
  expect(append.type).toBe("input_audio_buffer.append");
  expect(Buffer.from(append.audio, "base64").byteLength).toBe(2_400 * 2);
  session.end();
  session.end();
  expect(socket.sent.filter((message) => message.type === "input_audio_buffer.commit")).toHaveLength(1);

  socket.receive({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", delta: "各位" });
  socket.receive({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", delta: "债权人好" });
  socket.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", transcript: "各位债权人好。" });
  expect(seen.partial).toEqual(["各位", "各位债权人好"]);
  expect(seen.final).toEqual(["各位债权人好。"]);
  socket.receive({ type: "error", error: { type: "invalid_request_error", code: "input_audio_buffer_commit_empty" } });
  expect(seen.fail).toHaveLength(0);
  socket.receive({ type: "error", error: { type: "insufficient_quota", code: "insufficient_quota" } });
  expect(seen.fail).toEqual([{ provider: "openai", reason: "insufficient_quota", long: true, rotate: undefined }]);
  expect(socket.closed).toBe(true);
  socket.onclose?.({ code: 1006, reason: "" });
  expect(seen.fail).toHaveLength(1);
});

test("Google Live 转写会话：OAuth 头、setup 后才送音频、中间结果与定稿、goAway 轮换", async () => {
  let socket!: FakeSocket;
  const provider = googleProvider({
    project: "p", location: "global", model: "gemini-3.5-transcribe-live", language: "zh-CN", token: async () => "ya29.test",
  }, (url, headers) => (socket = new FakeSocket(url, headers)));
  const { seen, events } = recorder();
  const session = provider.open(events);
  session.append(new Int16Array(800));
  await tick();
  expect(socket.url).toBe("wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent");
  expect(socket.headers.Authorization).toBe("Bearer ya29.test");
  socket.open();
  expect(socket.sent).toEqual([{ setup: {
    model: "projects/p/locations/global/publishers/google/models/gemini-3.5-transcribe-live",
    generationConfig: { responseModalities: ["TEXT"] },
    inputAudioTranscription: { languageCodes: ["zh-CN"] },
  } }]);
  socket.receive({ setupComplete: {} });
  expect(socket.sent[1]).toMatchObject({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000" } } });
  socket.receive({ serverContent: { interimInputTranscription: { text: "现在开" } } });
  socket.receive({ serverContent: { inputTranscription: { text: "现在开始" } } });
  socket.receive({ serverContent: { interimInputTranscription: { text: "表决" } } });
  socket.receive({ serverContent: { inputTranscription: { text: "表决。", finished: true } } });
  expect(seen.partial).toEqual(["现在开", "现在开始", "现在开始表决", "现在开始表决。"]);
  expect(seen.final).toEqual(["现在开始表决。"]);
  session.end();
  expect(socket.sent.at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
  socket.receive({ serverContent: { inputTranscription: { text: "散会" } } });
  socket.receive({ goAway: { timeLeft: "60s" } });
  expect(seen.final).toEqual(["现在开始表决。", "散会"]);
  expect(seen.fail[0]).toMatchObject({ provider: "google", rotate: true, long: false });
});

test("Google Live：下一句紧接着开口也按时定稿上一句；句末一直没文字时回空定稿", async () => {
  let socket!: FakeSocket;
  const provider = googleProvider({
    project: "p", location: "global", model: "gemini-3.5-transcribe-live", token: async () => "t",
  }, (url, headers) => (socket = new FakeSocket(url, headers)));
  const { seen, events } = recorder();
  const session = provider.open(events);
  await tick();
  socket.open();
  socket.receive({ setupComplete: {} });
  session.append(new Int16Array(800));
  socket.receive({ serverContent: { inputTranscription: { text: "第一句。" } } });
  session.end();
  // 不到 1 秒就开始下一句：旧实现会因此取消上一句的定稿计时，导致 15 秒后被判故障。
  session.append(new Int16Array(800));
  socket.receive({ serverContent: { inputTranscription: { text: "第二" } } });
  await new Promise((resolve) => setTimeout(resolve, 3_100));
  expect(seen.final).toEqual(["第一句。第二"]);
  session.end();
  // 第二句结束后没有任何新文字：重试两次后回空定稿，释放等待。
  await new Promise((resolve) => setTimeout(resolve, 9_200));
  expect(seen.final).toEqual(["第一句。第二", ""]);
  expect(seen.fail).toEqual([]);
  session.close();
}, 20_000);

test("服务账号 JWT 换取并缓存 access token", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let calls = 0;
  let body = "";
  const token = serviceAccountToken({
    client_email: "svc@p.iam.gserviceaccount.com", project_id: "p", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  }, async (url, init) => {
    calls++;
    body = String(init.body);
    expect(url).toBe("https://oauth2.googleapis.com/token");
    return Response.json({ access_token: "ya29.x", expires_in: 3600 });
  });
  expect(await token()).toBe("ya29.x");
  expect(await token()).toBe("ya29.x");
  expect(calls).toBe(1);
  expect(new URLSearchParams(body).get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
});

type FakeHandle = ProviderSession & { audio: number; ends: number; closed: boolean; events: TranscribeEvents };
function fakeProvider(name: string) {
  const sessions: FakeHandle[] = [];
  const provider: TranscribeProvider = {
    name,
    open(events) {
      const handle: FakeHandle = {
        audio: 0, ends: 0, closed: false, events,
        append(pcm) { handle.audio += pcm.length; },
        end() { handle.ends++; },
        close() { handle.closed = true; },
      };
      sessions.push(handle);
      return handle;
    },
  };
  return { provider, sessions };
}

test("发言人流：提供方故障时冷却并转移到下一家，重放未定稿语句；全部不可用时报告一次", async () => {
  let now = 0;
  const google = fakeProvider("google");
  const openai = fakeProvider("openai");
  const health = new ProviderHealth(() => now);
  const out = { partial: [] as string[], final: [] as string[], unavailable: [] as string[], provider: [] as string[] };
  const stream = new SpeakerStream({ providers: [google.provider, openai.provider], health }, {
    partial: (text) => out.partial.push(text),
    final: (text) => out.final.push(text),
    unavailable: (reason) => out.unavailable.push(reason),
    provider: (name) => out.provider.push(name),
  }, { idleMs: 60_000, finalMs: 60_000 });

  stream.start();
  stream.audio(new Int16Array(1_600));
  stream.audio(new Int16Array(1_600));
  stream.end();
  expect(google.sessions[0]).toMatchObject({ audio: 3_200, ends: 1 });
  google.sessions[0]!.events.fail({ provider: "google", reason: "连接关闭 1011", long: false });
  expect(google.sessions[0]!.closed).toBe(true);
  expect(openai.sessions[0]).toMatchObject({ audio: 3_200, ends: 1 });
  expect(out.provider).toEqual(["google", "openai"]);
  openai.sessions[0]!.events.final("第一句");
  expect(out.final).toEqual(["第一句"]);

  // 已定稿的语句不再重放；冷却未到期时仍用 OpenAI。
  stream.audio(new Int16Array(800));
  openai.sessions[0]!.events.fail({ provider: "openai", reason: "insufficient_quota", long: true });
  expect(out.unavailable).toHaveLength(1);
  expect(health.failures()).toEqual([
    { provider: "google", reason: "连接关闭 1011" },
    { provider: "openai", reason: "insufficient_quota" },
  ]);
  stream.audio(new Int16Array(800));
  expect(out.unavailable).toHaveLength(1);

  // Google 短冷却到期后恢复：不可用期间缓冲的未定稿语音一并重放，不丢发言。
  now = 31_000;
  expect(health.failures()).toEqual([{ provider: "openai", reason: "insufficient_quota" }]);
  expect(health.msUntilAvailable()).toBe(600_000 - 31_000);
  stream.audio(new Int16Array(800));
  expect(google.sessions).toHaveLength(2);
  expect(google.sessions[1]!.audio).toBe(2_400);
  stream.audio(new Int16Array(400));
  expect(google.sessions[1]!.audio).toBe(2_800);
  stream.close();
  expect(google.sessions[1]!.closed).toBe(true);
});

test("发言人流：全部冷却时保留语音，冷却到期自动重开会话补转写", async () => {
  let now = 0;
  const google = fakeProvider("google");
  const health = new ProviderHealth(() => now);
  const out = { final: [] as string[], unavailable: [] as string[] };
  const stream = new SpeakerStream({ providers: [google.provider], health }, {
    partial: () => {}, final: (text) => out.final.push(text), unavailable: (reason) => out.unavailable.push(reason),
  }, { idleMs: 60_000, finalMs: 60_000, retryMs: 20 });
  stream.start();
  stream.audio(new Int16Array(1_000));
  google.sessions[0]!.events.fail({ provider: "google", reason: "连接关闭 1011", long: false });
  stream.audio(new Int16Array(1_000));
  stream.end();
  expect(out.unavailable).toHaveLength(1);
  expect(google.sessions).toHaveLength(1);
  // 冷却未到期时按间隔复查、继续缓冲；到期后无需新语音即自动重放整句并请求定稿。
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(google.sessions).toHaveLength(1);
  now = 30_000;
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(google.sessions).toHaveLength(2);
  expect(google.sessions[1]).toMatchObject({ audio: 2_000, ends: 1 });
  google.sessions[1]!.events.final("补上的一句");
  expect(out.final).toEqual(["补上的一句"]);
  stream.close();
});

test("发言人流：句末久等不到定稿视为故障并转移", async () => {
  const google = fakeProvider("google");
  const openai = fakeProvider("openai");
  const stream = new SpeakerStream({ providers: [google.provider, openai.provider], health: new ProviderHealth() }, {
    partial: () => {}, final: () => {}, unavailable: () => {},
  }, { idleMs: 60_000, finalMs: 5 });
  stream.audio(new Int16Array(1_600));
  stream.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(google.sessions[0]!.closed).toBe(true);
  expect(openai.sessions[0]).toMatchObject({ audio: 1_600, ends: 1 });
  stream.close();
});

test("16kHz 转 24kHz 长度为 1.5 倍且端点不变", () => {
  const out = upsampleTo24k(Int16Array.from([0, 300, 600, 900]));
  expect(out).toHaveLength(6);
  expect(out[0]).toBe(0);
  expect(out[3]).toBe(600);
});

test("音频流票据：仅主持人在转写开启后可换取、一次性、过期作废；文字写入房间", async () => {
  let now = 1_000;
  const service = new PrivateMeetingSfu({
    privateUrl: "http://127.0.0.1:1", signalUrl: "http://127.0.0.1:2", key: "ck-tests", secret: randomBytes(32).toString("hex"), maxSeats: 4,
  }, {
    createRoom: async ({ name }) => new Room({ name }),
    listRooms: async () => [],
    deleteRoom: async () => {},
    removeParticipant: async () => {},
    updateParticipant: async () => new ParticipantInfo(),
  }, () => now);
  const host = { workspace: "workspace1", subject: "host", name: "主持人", expiresAt: now + 600_000 };
  const member = { ...host, subject: "member", name: "成员" };
  const room = await service.create(host, 2);
  const guest = await service.invite(host, room.id, member.subject, "speaker");

  expect(() => service.setTranscribing(host, room.id, true)).toThrow();
  const google = fakeProvider("google");
  const health = new ProviderHealth(() => now);
  service.setTranscribeRouter({ providers: [google.provider], health });
  expect(() => service.issueTranscriptTicket(host, room.id)).toThrow("实时转写未开启");
  expect(service.isTranscriptionPaused("workspace1", room.id)).toBe(false);
  service.setTranscribing(host, room.id, true);
  // 唯一的提供方冷却中：参会人端据此显示「转写暂时中断」，冷却到期自动恢复。
  health.markDown({ provider: "google", reason: "等待定稿超时", long: false });
  expect(service.isTranscriptionPaused("workspace1", room.id)).toBe(true);
  expect(service.isTranscriptionPaused("other", room.id)).toBe(false);
  now += 30_001;
  expect(service.isTranscriptionPaused("workspace1", room.id)).toBe(false);
  expect(() => service.issueTranscriptTicket(member, room.id)).toThrow();

  const { ticket } = service.issueTranscriptTicket(host, room.id);
  const lease = service.claimTranscriptTicket(ticket)!;
  expect(lease.roomId).toBe(room.id);
  expect(service.claimTranscriptTicket(ticket)).toBeUndefined();
  const late = service.issueTranscriptTicket(host, room.id).ticket;
  now += 31_000;
  expect(service.claimTranscriptTicket(late)).toBeUndefined();

  expect(service.transcriptSpeaker(lease, "PA_unknown")).toBeUndefined();
  expect(service.transcriptSpeaker(lease, guest.id)).toBe(guest.name);
  service.transcriptPartial(lease, guest.id, "各位债权");
  expect(service.transcript(member, room.id, 0).live).toEqual([{ speaker: guest.name, text: "各位债权", at: now }]);
  service.transcriptFinal(lease, guest.id, "各位债权人好");
  expect(service.transcript(member, room.id, 0)).toMatchObject({
    transcribing: true, latest: 1, live: [], segments: [{ seq: 1, speaker: guest.name, text: "各位债权人好" }],
  });
  expect(() => service.transcript({ ...host, subject: "stranger" }, room.id, 0)).toThrow();

  service.setTranscribing(host, room.id, false);
  expect(service.transcriptStreamOpen(lease)).toBe(false);
  service.transcriptFinal(lease, guest.id, "关闭后不再写入");
  expect(service.transcript(member, room.id, 0).latest).toBe(1);
});

test("服务账号 JSON 接受 base64 与原样两种写法，私钥里字面的 \\n 还原为换行", () => {
  const account = { type: "service_account", project_id: "p", client_email: "sa@p.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----\n" };
  const json = JSON.stringify(account);
  expect(parseServiceAccount(json)?.private_key).toBe(account.private_key);
  expect(parseServiceAccount(` ${Buffer.from(json).toString("base64")}\n`)).toMatchObject({ project_id: "p", private_key: account.private_key });
  const doubled = JSON.stringify({ ...account, private_key: account.private_key.replace(/\n/g, "\\n") });
  expect(parseServiceAccount(doubled)?.private_key).toBe(account.private_key);
  expect(parseServiceAccount("not-json")).toBeUndefined();
  expect(parseServiceAccount("")).toBeUndefined();
});
