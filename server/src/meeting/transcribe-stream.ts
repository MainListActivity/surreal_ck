/**
 * 每位发言人一条流式转写，按配置顺序在多家提供方之间自动故障转移：
 * - 连接失败、鉴权 / 额度错误、连接意外断开、句末久等不到定稿，都会让该提供方进入冷却，
 *   换下一家重开会话，并把尚未拿到定稿的语句音频重放过去；
 * - 冷却期内的提供方不再尝试；全部冷却时报告不可用并丢弃音频，冷却到期后自动恢复；
 * - 发言人长时间不说话就关掉上游会话，下次说话再开，避免空连接占额度。
 */
import type { ProviderFailure, ProviderSession, TranscribeProvider } from "./transcribe-providers";

const SHORT_COOLDOWN_MS = 30_000;
const LONG_COOLDOWN_MS = 10 * 60_000;
const IDLE_CLOSE_MS = 30_000;
/** 句末后等定稿的上限；超时视为该提供方故障。 */
const FINAL_TIMEOUT_MS = 15_000;
/** 为重放保留的音频上限（约 60 秒）。 */
const REPLAY_SAMPLES = 16_000 * 60;

export class ProviderHealth {
  private readonly down = new Map<string, number>();
  private readonly reasons = new Map<string, string>();

  constructor(private readonly now = Date.now) {}

  available(name: string): boolean {
    return (this.down.get(name) ?? 0) <= this.now();
  }

  markDown(failure: ProviderFailure): void {
    if (failure.rotate) return;
    const until = this.now() + (failure.long ? LONG_COOLDOWN_MS : SHORT_COOLDOWN_MS);
    this.down.set(failure.provider, Math.max(this.down.get(failure.provider) ?? 0, until));
    this.reasons.set(failure.provider, failure.reason);
  }

  /** 冷却中的提供方及最近一次失败原因，供主持人端排障显示（不含凭据）。 */
  failures(): { provider: string; reason: string }[] {
    return [...this.down].filter(([name]) => !this.available(name))
      .map(([provider]) => ({ provider, reason: this.reasons.get(provider) ?? "" }));
  }
}

export type TranscribeRouter = { providers: readonly TranscribeProvider[]; health: ProviderHealth };

export type SpeakerSink = {
  partial(text: string): void;
  final(text: string): void;
  /** 当前所有提供方都不可用；同一状态只报一次。 */
  unavailable(reason: string): void;
  provider?(name: string): void;
};

type Utterance = { audio: Int16Array[]; samples: number; ended: boolean };

export class SpeakerStream {
  private session?: { provider: TranscribeProvider; handle: ProviderSession };
  /** 已送出但尚未拿到定稿的语句（含正在说的这一句），用于故障转移时重放。 */
  private pending: Utterance[] = [];
  private current?: Utterance;
  private idle?: ReturnType<typeof setTimeout>;
  private waiting?: ReturnType<typeof setTimeout>;
  private reportedUnavailable = false;
  private closed = false;

  constructor(
    private readonly router: TranscribeRouter,
    private readonly sink: SpeakerSink,
    private readonly timing = { idleMs: IDLE_CLOSE_MS, finalMs: FINAL_TIMEOUT_MS },
  ) {}

  start(): void {
    if (this.closed) return;
    if (this.current && !this.current.ended) return;
    this.current = { audio: [], samples: 0, ended: false };
    this.pending.push(this.current);
    this.trimPending();
  }

  audio(pcm: Int16Array): void {
    if (this.closed || !pcm.length) return;
    if (!this.current || this.current.ended) this.start();
    const utterance = this.current!;
    utterance.audio.push(pcm);
    utterance.samples += pcm.length;
    this.trimPending();
    this.touch();
    this.ensure()?.append(pcm);
  }

  end(): void {
    if (this.closed || !this.current || this.current.ended) return;
    this.current.ended = true;
    this.session?.handle.end();
    this.touch();
    if (this.session && !this.waiting) this.waiting = setTimeout(() => this.timeout(), this.timing.finalMs);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.session?.handle.close();
    this.session = undefined;
    this.pending = [];
    this.current = undefined;
    this.sink.partial("");
  }

  private trimPending(): void {
    let total = this.pending.reduce((sum, item) => sum + item.samples, 0);
    while (total > REPLAY_SAMPLES && this.pending.length > 1) total -= this.pending.shift()!.samples;
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.pending.length) return this.touch();
      this.session?.handle.close();
      this.session = undefined;
    }, this.timing.idleMs);
  }

  private clearTimers(): void {
    if (this.idle) clearTimeout(this.idle);
    if (this.waiting) clearTimeout(this.waiting);
    this.idle = this.waiting = undefined;
  }

  private timeout(): void {
    this.waiting = undefined;
    const session = this.session;
    if (!session || !this.pending.some((item) => item.ended)) return;
    this.failover({ provider: session.provider.name, reason: "等待定稿超时", long: false });
  }

  /** 取当前会话，没有就按顺序开一个可用提供方的会话。 */
  private ensure(): ProviderSession | undefined {
    if (this.session) return this.session.handle;
    const provider = this.router.providers.find((item) => this.router.health.available(item.name));
    if (!provider) {
      if (!this.reportedUnavailable) {
        this.reportedUnavailable = true;
        this.sink.unavailable("实时转写服务暂不可用，稍后会自动重试");
      }
      this.pending = [];
      this.current = undefined;
      return;
    }
    this.reportedUnavailable = false;
    const session = { provider } as { provider: TranscribeProvider; handle: ProviderSession };
    session.handle = provider.open({
      partial: (text) => { if (this.session === session) this.sink.partial(text); },
      final: (text) => {
        if (this.session !== session) return;
        this.settled();
        if (text) this.sink.final(text);
        else this.sink.partial("");
      },
      fail: (failure) => { if (this.session === session) this.failover(failure); },
    });
    this.session = session;
    this.sink.provider?.(provider.name);
    return session.handle;
  }

  /** 拿到一条定稿：最早一句已结束的语句视为完成。 */
  private settled(): void {
    const index = this.pending.findIndex((item) => item.ended);
    if (index >= 0) this.pending.splice(0, index + 1);
    if (this.waiting) clearTimeout(this.waiting);
    this.waiting = undefined;
    if (this.pending.some((item) => item.ended)) this.waiting = setTimeout(() => this.timeout(), this.timing.finalMs);
  }

  private failover(failure: ProviderFailure): void {
    this.router.health.markDown(failure);
    console.warn("[meeting-transcript] provider failed", { provider: failure.provider, reason: failure.reason, rotate: Boolean(failure.rotate) });
    this.session?.handle.close();
    this.session = undefined;
    if (this.waiting) clearTimeout(this.waiting);
    this.waiting = undefined;
    this.sink.partial("");
    const replay = this.pending;
    if (!replay.length) return;
    const handle = this.ensure();
    if (!handle) return;
    for (const utterance of replay) {
      for (const chunk of utterance.audio) handle.append(chunk);
      if (utterance.ended) handle.end();
    }
    if (replay.some((item) => item.ended)) this.waiting = setTimeout(() => this.timeout(), this.timing.finalMs);
  }
}
