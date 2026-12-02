import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { ParticipantInfo, Room } from "@livekit/protocol";
import { meetingTranscriberFromEnv } from "../routes/meeting-sfu";
import { PrivateMeetingSfu } from "./sfu";
import {
  cleanTranscriptText, RoomTranscript, TRANSCRIPT_SAMPLE_RATE, TranscriptLimits, transcribeWav, validateTranscriptWav,
} from "./transcription";

function wav(ms: number, { rate = TRANSCRIPT_SAMPLE_RATE, channels = 1, bits = 16 } = {}) {
  const samples = Math.round((rate * ms) / 1000);
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, 36 + samples * 2, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, bits, true);
  bytes.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, samples * 2, true);
  return bytes;
}

test("只接受 16kHz 单声道 16 位、0.4–15 秒的 WAV", () => {
  expect(validateTranscriptWav(wav(2_000)).durationMs).toBe(2_000);
  expect(() => validateTranscriptWav(wav(200))).toThrow("音频格式无效");
  expect(() => validateTranscriptWav(wav(2_000, { rate: 48_000 }))).toThrow("音频格式无效");
  expect(() => validateTranscriptWav(wav(2_000, { channels: 2 }))).toThrow("音频格式无效");
  expect(() => validateTranscriptWav(new Uint8Array(100))).toThrow("音频格式无效");
  const truncated = wav(2_000).subarray(0, 1_000);
  expect(() => validateTranscriptWav(truncated)).toThrow("音频格式无效");
});

test("清理模型输出里的占位与引号", () => {
  expect(cleanTranscriptText(" “各位债权人好。” ")).toBe("各位债权人好。");
  expect(cleanTranscriptText("（无人声）")).toBe("");
  expect(cleanTranscriptText("无")).toBe("");
  expect(cleanTranscriptText("```\n现在开始表决\n```")).toBe("现在开始表决");
  expect(cleanTranscriptText(42)).toBe("");
});

test("转写请求走 OpenAI 兼容 chat/completions 的 input_audio，失败不泄露上游细节", async () => {
  let seen: { url: string; body: Record<string, unknown>; auth: string | null } | undefined;
  const text = await transcribeWav({ baseUrl: "https://gw.example/v1/", apiKey: "k", model: "gcp-ai/gemini-3.5-flash" }, wav(1_000),
    async (url, init) => {
      seen = { url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") };
      return Response.json({ choices: [{ message: { content: "现在开始第一次债权人会议。" } }] });
    });
  expect(text).toBe("现在开始第一次债权人会议。");
  expect(seen?.url).toBe("https://gw.example/v1/chat/completions");
  expect(seen?.auth).toBe("Bearer k");
  expect(seen?.body.model).toBe("gcp-ai/gemini-3.5-flash");
  expect(JSON.stringify(seen?.body)).toContain('"type":"input_audio"');

  const failure = transcribeWav({ baseUrl: "https://gw.example/v1", apiKey: "k", model: "m" }, wav(1_000),
    async () => new Response("secret upstream detail", { status: 500 }));
  await expect(failure).rejects.toMatchObject({ status: 503, message: "转写服务暂不可用（上游 500），请稍后重试" });
});

test("房间文字只保留最近若干段，按顺序号增量读取", () => {
  const transcript = new RoomTranscript();
  for (let index = 0; index < 405; index++) transcript.append("甲", `第${index}段`, index);
  expect(transcript.latest).toBe(405);
  expect(transcript.after(0)).toHaveLength(400);
  expect(transcript.after(403).map((segment) => segment.seq)).toEqual([404, 405]);
});

test("每房间限制并发与每分钟段数", () => {
  let now = 0;
  const limits = new TranscriptLimits(2, 3, () => now);
  const first = limits.acquire("r");
  limits.acquire("r");
  expect(() => limits.acquire("r")).toThrow("转写请求过于频繁");
  first();
  first();
  limits.acquire("r");
  expect(() => limits.acquire("r")).toThrow("转写请求过于频繁");
  now = 61_000;
  expect(() => limits.acquire("other")).not.toThrow();
});

test("网关配置齐备且模型非 off 才开放转写", () => {
  const base = { AI_BASE_URL: "https://gw.example/v1", AI_API_KEY: "k", MEETING_TRANSCRIBE_MODEL: "gcp-ai/gemini-3.5-flash" };
  expect(meetingTranscriberFromEnv(base)).toBeFunction();
  expect(meetingTranscriberFromEnv({ ...base, MEETING_TRANSCRIBE_MODEL: "off" })).toBeUndefined();
  expect(meetingTranscriberFromEnv({ ...base, AI_API_KEY: undefined })).toBeUndefined();
});

test("只有主持人在开启转写后能上传音频，参会成员可读文字", async () => {
  const service = new PrivateMeetingSfu({
    privateUrl: "http://127.0.0.1:1", signalUrl: "http://127.0.0.1:2", key: "ck-tests", secret: randomBytes(32).toString("hex"), maxSeats: 4,
  }, {
    createRoom: async ({ name }) => new Room({ name }),
    listRooms: async () => [],
    deleteRoom: async () => {},
    removeParticipant: async () => {},
    updateParticipant: async () => new ParticipantInfo(),
  });
  const host = { workspace: "workspace1", subject: "host", name: "主持人", expiresAt: Date.now() + 60_000 };
  const member = { ...host, subject: "member", name: "成员" };
  const room = await service.create(host, 2);
  const guest = await service.invite(host, room.id, member.subject, "speaker");
  const hostIdentity = service.participants(host, room.id).find((person) => person.role === "host")!.id;

  await expect(service.transcribe(host, room.id, hostIdentity, wav(1_000))).rejects.toMatchObject({ status: 503 });
  expect(() => service.setTranscribing(host, room.id, true)).toThrow();

  const heard: number[] = [];
  service.setTranscriber(async (audio) => { heard.push(audio.byteLength); return "各位债权人好"; });
  await expect(service.transcribe(host, room.id, hostIdentity, wav(1_000))).rejects.toMatchObject({ status: 409 });
  expect(service.setTranscribing(host, room.id, true)).toMatchObject({ transcribing: true });
  expect(() => service.setTranscribing(member, room.id, false)).toThrow();
  expect(service.recordingState(member, room.id)).toMatchObject({ transcribing: true });

  await expect(service.transcribe(member, room.id, guest.id, wav(1_000))).rejects.toMatchObject({ status: 403 });
  await expect(service.transcribe(host, room.id, "PA_unknown", wav(1_000))).rejects.toMatchObject({ status: 400 });
  await expect(service.transcribe(host, room.id, guest.id, wav(100))).rejects.toMatchObject({ status: 400 });
  expect(heard).toHaveLength(0);

  const { segment } = await service.transcribe(host, room.id, guest.id, wav(1_000));
  expect(segment).toMatchObject({ seq: 1, speaker: guest.name, text: "各位债权人好" });
  expect(service.transcript(member, room.id, 0).segments).toHaveLength(1);
  expect(service.transcript(member, room.id, 1).segments).toHaveLength(0);
  expect(() => service.transcript({ ...host, subject: "stranger" }, room.id, 0)).toThrow();

  expect(service.setTranscribing(host, room.id, false)).not.toHaveProperty("transcribing");
  await expect(service.transcribe(host, room.id, guest.id, wav(1_000))).rejects.toMatchObject({ status: 409 });
});
