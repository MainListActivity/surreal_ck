import { getWebRuntimeConfig } from "../../runtime-config";
import { meetingRuntime } from "../i18n/meeting-runtime";
import type {
  MeetingSfuCredentials,
  MeetingSfuParticipant,
  MeetingSfuRoom,
  RosterMeetingFocus,
} from "@surreal-ck/shared";
import type { Track } from "livekit-client";
import { refresh } from "../auth";

export type MeetingSubscription = {
  id: string;
  identity: string;
  source: Track.Source;
  host: boolean;
  cohost?: boolean;
};

export function selectedMeetingSubscriptions(
  publications: MeetingSubscription[],
  activeSpeakers: string[],
  policy: "desktop" | "mobile" | "audio",
  focus?: RosterMeetingFocus,
): Set<string> {
  const host = publications.find((item) => item.host)?.identity;
  const audio = publications.filter((item) => item.source === "microphone");
  const speaker = activeSpeakers.find((identity) => audio.some((item) => item.identity === identity))
    ?? (audio.some((item) => item.identity === host) ? host : audio[0]?.identity);
  const selected = new Set(audio.filter((item) => policy === "desktop" || item.identity === speaker).map((item) => item.id));
  if (policy !== "audio") {
    if (focus) {
      const share = publications.filter((item) => (item.host || item.cohost) && item.source === "screen_share")
        .sort((a, b) => Number(b.host) - Number(a.host) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
      const camera = publications.find((item) => item.host && item.source === "camera");
      const video = focus === "speaker" ? camera : focus === "screen" ? share : share ?? camera;
      if (video) {
        selected.add(video.id);
        if (video === share) {
          const shareAudio = publications.find((item) => item.identity === share.identity && item.source === "screen_share_audio");
          if (shareAudio) selected.add(shareAudio.id);
        }
      }
      return selected;
    }
    const shares = publications.filter((item) => item.source === "screen_share");
    const share = shares.find((item) => item.host) ?? shares.find((item) => item.identity === speaker) ?? shares[0];
    const camera = policy === "desktop" && publications.find(
      (item) => item.source === "camera" && item.identity === speaker,
    );
    if (share) {
      selected.add(share.id);
      if (policy === "desktop") {
        for (const item of publications) {
          if (item.source === "screen_share_audio" && item.identity === share.identity) selected.add(item.id);
        }
      }
    } else if (camera) selected.add(camera.id);
  }
  return selected;
}

export class SfuRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

async function send(path: string, method: "GET" | "POST" | "DELETE", body?: unknown, stream?: AbortSignal): Promise<Response> {
  const token = await refresh();
  if (!token) throw new SfuRequestError(401, meetingRuntime().meetingSignIn);
  const response = await fetch(`${getWebRuntimeConfig()?.apiBaseUrl ?? ""}/api/meeting/sfu${path}`, {
    method,
    headers: {
      ...(stream ? { Accept: "text/event-stream" } : {}),
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(method !== "GET" && body !== undefined ? { body: JSON.stringify(body) } : {}),
    cache: "no-store",
    signal: stream ?? AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
    throw new SfuRequestError(response.status, data?.error?.message ?? meetingRuntime().privateUnavailable, data?.error?.code);
  }
  return response;
}

async function request<T>(path: string, method: "GET" | "POST" | "DELETE" = "GET", body?: unknown): Promise<T> {
  const response = await send(path, method, body);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

const roomPath = (id: string) => `/rooms/${encodeURIComponent(id)}`;
export type MeetingRecordingState = { recording: boolean; consentRequired: boolean; stopped?: boolean; interrupted?: boolean; transcribing?: boolean };
/** speakerId 为参会人 identity（新版服务端返回），用于持久化「谁说了什么」。 */
export type MeetingTranscriptSegment = { seq: number; speaker: string; text: string; at: number; speakerId?: string };
/** 某位发言人正在说、尚未定稿的文字。 */
export type MeetingTranscriptLive = { speaker: string; text: string; at: number };
export type MeetingTranscript = { transcribing: boolean; latest: number; segments: MeetingTranscriptSegment[]; live?: MeetingTranscriptLive[] };
/** 转写音频流的 WebSocket 地址；VITE_API_BASE_URL 为空时与页面同源。 */
export function transcriptStreamUrl(ticket: string, base = getWebRuntimeConfig()?.apiBaseUrl ?? "", page = window.location.href): string {
  const url = new URL(`${base}/api/meeting/sfu/transcription/stream`, page);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}
// 每帧为单行 JSON，TCP 分段可能落在 UTF-8 字符或换行符中间。
export async function readTranscriptStream(response: Response, apply: (state: MeetingTranscript) => void) {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    apply(await response.json() as MeetingTranscript); // 发布窗口兼容旧服务端
    return false;
  }
  if (!response.body) throw new Error(meetingRuntime().privateUnavailable);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return true;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) apply(JSON.parse(line.slice(5)) as MeetingTranscript);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function watchTranscript(id: string, after: number, signal: AbortSignal, apply: (state: MeetingTranscript) => void) {
  const idle = new AbortController();
  const combined = AbortSignal.any([signal, idle.signal]);
  let received = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function arm() {
    clearTimeout(timer);
    // 服务端每 750 ms 检查，约 5.25 秒一帧。允许漏一帧，仍留出重连时间。
    timer = setTimeout(() => idle.abort(), 12_000);
  }
  arm();
  try {
    const response = await send(`${roomPath(id)}/transcript?after=${after}`, "GET", undefined, combined);
    const start = Date.now();
    const streamed = await readTranscriptStream(response, (state) => {
      if (combined.aborted) return;
      received = true;
      arm();
      apply(state);
    });
    if (streamed && Date.now() - start < 10_000 && !signal.aborted) throw new Error(meetingRuntime().privateUnavailable);
    return streamed;
  } catch (cause) {
    // 有效订阅进入静默后按正常轮换续读，避免沿用建连阶段累积的失败退避。
    // 没有收到任何帧的连续建连失败仍走指数退避。
    if (received && idle.signal.aborted && !signal.aborted) return true;
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

export const meetingSfuApi = {
  watchTranscript,
  availability: () => request<{ enabled: boolean; maxSeats: number; transcription?: boolean }>("/availability"),
  create: (seats: number) => request<MeetingSfuRoom>("/rooms", "POST", { seats, mode: "daily", large: true }),
  recording: (id: string) => request<MeetingRecordingState>(`${roomPath(id)}/recording`),
  startRecording: (id: string) => request<MeetingRecordingState>(`${roomPath(id)}/recording`, "POST"),
  stopRecording: (id: string) => request<MeetingRecordingState>(`${roomPath(id)}/recording`, "DELETE"),
  startTranscription: (id: string) => request<MeetingRecordingState>(`${roomPath(id)}/transcription`, "POST"),
  stopTranscription: (id: string) => request<MeetingRecordingState>(`${roomPath(id)}/transcription`, "DELETE"),
  transcript: (id: string, after = 0) => request<MeetingTranscript>(`${roomPath(id)}/transcript?after=${after}`),
  /** 主持人开音频流前换取一次性票据（30 秒内有效）。 */
  transcriptTicket: (id: string) => request<{ ticket: string }>(`${roomPath(id)}/transcription/ticket`, "POST"),
  /** 主持人端落库管线断开且自动重建无效时上报一次：服务端写 ops_alert，运维能看见纪要缺段风险。 */
  reportTranscriptionPersistenceInterrupted: (id: string) =>
    request<void>(`${roomPath(id)}/transcription/persistence-alert`, "POST"),
  credentials: (id: string, consent = false) =>
    request<MeetingSfuCredentials>(`${roomPath(id)}/credentials`, "POST", consent ? { consent } : undefined),
  list: (id: string) => request<MeetingSfuParticipant[]>(`${roomPath(id)}/participants`),
  invite: (id: string, subject: string, role: "speaker" | "listener" | "cohost") =>
    request<MeetingSfuParticipant>(`${roomPath(id)}/participants`, "POST", { subject, role }),
  kick: (id: string, identity: string) => request<void>(`${roomPath(id)}/participants/${encodeURIComponent(identity)}`, "DELETE"),
  stopPublishing: (id: string, identity: string, expectedEpoch: number) =>
    request<void>(`${roomPath(id)}/participants/${encodeURIComponent(identity)}/stop-publishing`, "POST", { expectedEpoch }),
  allowPublishing: (id: string, identity: string, expectedEpoch: number) =>
    request<void>(`${roomPath(id)}/participants/${encodeURIComponent(identity)}/allow-publishing`, "POST", { expectedEpoch }),
  end: (id: string) => request<void>(roomPath(id), "DELETE"),
};
