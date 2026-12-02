/**
 * 转写音频流：主持人浏览器与服务端之间的一条 WebSocket，多位发言人按槽位复用。
 * - 文本帧为控制消息：{t:"speaker",i,id} 声明槽位、{t:"start"|"end"|"leave",i}；
 * - 二进制帧为 [槽位号 1 字节][16kHz 16 位小端 PCM]；
 * - 服务端回 {t:"error",m} 表示当前所有转写提供方都不可用等可读原因；{t:"provider"} 表示已接通某家提供方。
 * 握手不能带 Authorization，先用登录会话换 30 秒一次性票据；断线按退避自动重连并重新声明槽位。
 */
import type { TranscriptSink } from "./meeting-transcriber";

export type SocketOptions = {
  ticket: () => Promise<string>;
  url: (ticket: string) => string;
  /** 重连后要重新声明的槽位。 */
  speakers: () => { slot: number; id: string }[];
  onerror: (message: string) => void;
  /** 服务端重新接通了转写提供方，之前的不可用提示可以撤下。 */
  onrecover?: () => void;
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
        this.options.onerror(error instanceof Error ? error.message : "实时转写已停止");
        return;
      }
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
        const message = JSON.parse(data) as { t?: unknown; m?: unknown };
        if (message.t === "error" && typeof message.m === "string") this.options.onerror(message.m);
        else if (message.t === "provider") this.options.onrecover?.();
      } catch { /* 忽略无法解析的消息 */ }
    };
    socket.onclose = ({ code }: CloseEvent) => {
      if (this.socket === socket) this.socket = undefined;
      if (this.closed) return;
      if (code === 1008) this.options.onerror("转写音频流被服务端拒绝，正在重连");
      this.schedule();
    };
  }

  private schedule(): void {
    if (this.closed || this.retry) return;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    this.attempt++;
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
