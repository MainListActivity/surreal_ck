/**
 * 转写音频流：主持人浏览器与服务端之间的一条 WebSocket，多位发言人按槽位复用。
 * - 文本帧为控制消息：{t:"speaker",i,id} 声明槽位、{t:"start"|"end"|"leave",i}；
 * - 二进制帧为 [槽位号 1 字节][16kHz 16 位小端 PCM]；
 * - 服务端回 {t:"error",code} 表示当前所有转写提供方都不可用等可读原因；{t:"provider"} 表示已接通某家提供方。
 * 握手不能带 Authorization，先用登录会话换 30 秒一次性票据；断线按退避自动重连并重新声明槽位。
 */
import { meetingZh } from "../i18n/meeting.zh";
import type { TranscriptStreamErrorCode } from "@surreal-ck/shared/meeting-presentation";
import { parseTranscriptAdmissionReason, TRANSCRIPT_ADMISSION_CLOSE,
  type TranscriptAdmissionReason } from "@surreal-ck/shared/meeting-transcript-admission";
import { SfuRequestError } from "./sfu";
import type { TranscriptSink } from "./meeting-transcriber";

const admissionIssues = {
  "monthly-limit": "monthlyLimit",
  "trial-ended": "trialEnded",
  occupied: "allowanceOccupied",
  "service-error": "admissionUnavailable",
  "not-entitled": "admissionNotEntitled",
} as const satisfies Record<TranscriptAdmissionReason, string>;

export type TranscriptIssue = TranscriptStreamErrorCode | "rejected" | "stopped" | "inactive" | "quotaExceeded"
  | typeof admissionIssues[TranscriptAdmissionReason];

export type SocketOptions = {
  ticket: () => Promise<string>;
  url: (ticket: string) => string;
  /** 重连后要重新声明的槽位。 */
  speakers: () => { slot: number; id: string }[];
  onerror: (code: TranscriptIssue) => void;
  /** 服务端重新接通了转写提供方，之前的不可用提示可以撤下。 */
  onrecover?: () => void;
  /** 已建立或将建立的通道中断、转入重试：提供方接通状态作废，须重新证明。 */
  oninterrupt?: () => void;
  /** 票据换取失败且不应再重试（如转写已关闭、无权限）。 */
  fatal?: (error: unknown) => boolean;
  socket?: (url: string) => WebSocket;
};

const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000];
/** 积压超过约 2 秒音频就丢帧，避免网络卡顿时内存堆积。 */
const MAX_BUFFERED = 16_000 * 2 * 2;

export class TranscriptSocket implements TranscriptSink {
  private socket?: WebSocket;
  private attempt = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;
  private connecting = false;

  constructor(private readonly options: SocketOptions) {
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (this.closed || this.connecting) return;
    this.connecting = true;
    let ticket: string;
    try {
      ticket = await this.options.ticket();
    } catch (error) {
      this.connecting = false;
      if (this.closed) return;
      if (this.options.fatal?.(error)) {
        const inactive = error instanceof SfuRequestError && error.code === "meeting-transcript-off"
          || error instanceof Error && error.message === meetingZh.feedback.transcript.inactive;
        this.options.onerror(inactive ? "inactive" : "stopped");
        return;
      }
      this.options.oninterrupt?.();
      this.schedule();
      return;
    }
    this.connecting = false;
    if (this.closed) return;
    const socket = (this.options.socket ?? ((url) => new WebSocket(url)))(this.options.url(ticket));
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      this.attempt = 0;
      for (const { slot, id } of this.options.speakers()) this.control({ t: "speaker", i: slot, id });
    };
    socket.onmessage = ({ data }: MessageEvent) => {
      if (typeof data !== "string") return;
      try {
        const message = JSON.parse(data) as { t?: unknown; code?: unknown; m?: unknown };
        if (message.t === "error") {
          const missing = message.code === "speakerMissing" || message.m === meetingZh.feedback.transcript.speakerMissing;
          this.options.onerror(missing ? "speakerMissing" : "unavailable");
        }
        else if (message.t === "provider") this.options.onrecover?.();
      } catch { /* 忽略无法解析的消息 */ }
    };
    socket.onclose = ({ code, reason }: CloseEvent) => {
      if (this.socket === socket) this.socket = undefined;
      if (this.closed) return;
      if (code === TRANSCRIPT_ADMISSION_CLOSE) {
        const rejected = parseTranscriptAdmissionReason(reason);
        this.options.onerror(rejected ? admissionIssues[rejected] : "quotaExceeded");
        return;
      }
      if (code === 1008) this.options.onerror("rejected");
      this.options.oninterrupt?.();
      this.schedule(code === 1012);
    };
  }

  private schedule(restart = false): void {
    if (this.closed || this.retry) return;
    // 1012（service restart）：服务端主动宣告重启，立即重连，不消耗退避阶梯。
    const delay = restart
      ? Math.floor(Math.random() * 250)
      : BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    if (!restart) this.attempt++;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.connect();
    }, delay);
  }

  private control(message: Record<string, unknown>): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  speaker(slot: number, id: string): void { this.control({ t: "speaker", i: slot, id }); }
  start(slot: number): void { this.control({ t: "start", i: slot }); }
  end(slot: number): void { this.control({ t: "end", i: slot }); }
  leave(slot: number): void { this.control({ t: "leave", i: slot }); }

  audio(slot: number, pcm: Int16Array): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_BUFFERED) return;
    const frame = new Uint8Array(1 + pcm.byteLength);
    frame[0] = slot;
    frame.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 1);
    socket.send(frame);
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000);
  }
}
