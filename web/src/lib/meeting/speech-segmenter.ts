/**
 * 会议实时转写的语音闸门：输入 16kHz 单声道浮点采样，按能量判断有无人声。
 * 检测到开口（连续几帧人声）即开始一句并带上少量起音前的静音，之后边说边按 100ms 一块送出；
 * 停顿约 0.7 秒结束这一句，单句最长 30 秒强制断句。静音期间不送音频，节省上游转写额度。
 * 纯逻辑、不依赖 Web Audio，便于单测；采集与上送在 meeting-transcriber.ts。
 */
export const SEGMENT_SAMPLE_RATE = 16_000;

export type GateOptions = {
  /** 帧长（采样数），20ms。 */
  frame?: number;
  /** 判定为人声的 RMS 下限。 */
  threshold?: number;
  /** 连续多少帧人声才算开口，过滤咳嗽、敲击。 */
  onsetFrames?: number;
  /** 停顿多久结束一句（毫秒）。 */
  silenceMs?: number;
  /** 单句最长（毫秒）。 */
  maxMs?: number;
  /** 起音前保留的静音（毫秒），避免吞掉第一个字。 */
  preRollMs?: number;
  /** 每块上送的时长（毫秒）。 */
  chunkMs?: number;
};

export type GateEvents = {
  start(): void;
  audio(pcm: Int16Array): void;
  end(): void;
};

export function toPcm16(samples: Float32Array): Int16Array {
  const output = new Int16Array(samples.length);
  samples.forEach((value, index) => {
    const clamped = Math.max(-1, Math.min(1, value));
    output[index] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  });
  return output;
}

export class SpeechGate {
  private readonly frame: number;
  private readonly threshold: number;
  private readonly onsetFrames: number;
  private readonly silenceFrames: number;
  private readonly maxSamples: number;
  private readonly preRollFrames: number;
  private readonly chunkSamples: number;
  private pending = new Float32Array(0);
  private preRoll: Float32Array[] = [];
  private onset = 0;
  private speaking = false;
  private silent = 0;
  private samples = 0;
  private batch: Float32Array[] = [];
  private batched = 0;

  constructor(private readonly events: GateEvents, options: GateOptions = {}) {
    this.frame = options.frame ?? 320;
    this.threshold = options.threshold ?? 0.012;
    const frameMs = (this.frame / SEGMENT_SAMPLE_RATE) * 1000;
    this.onsetFrames = options.onsetFrames ?? 3;
    this.silenceFrames = Math.ceil((options.silenceMs ?? 700) / frameMs);
    this.maxSamples = Math.floor(((options.maxMs ?? 30_000) / 1000) * SEGMENT_SAMPLE_RATE);
    this.preRollFrames = Math.ceil((options.preRollMs ?? 300) / frameMs);
    this.chunkSamples = Math.floor(((options.chunkMs ?? 100) / 1000) * SEGMENT_SAMPLE_RATE);
  }

  push(input: Float32Array): void {
    const merged = new Float32Array(this.pending.length + input.length);
    merged.set(this.pending);
    merged.set(input, this.pending.length);
    let offset = 0;
    for (; offset + this.frame <= merged.length; offset += this.frame) {
      this.pushFrame(merged.slice(offset, offset + this.frame));
    }
    this.pending = merged.slice(offset);
  }

  /** 停止采集：正在说的这一句立即结束。 */
  flush(): void {
    if (this.speaking) this.finish();
    this.pending = new Float32Array(0);
    this.preRoll = [];
    this.onset = 0;
  }

  private pushFrame(frame: Float32Array): void {
    let sum = 0;
    for (const value of frame) sum += value * value;
    const voiced = Math.sqrt(sum / frame.length) >= this.threshold;
    if (!this.speaking) {
      this.preRoll.push(frame);
      if (this.preRoll.length > this.preRollFrames + this.onsetFrames) this.preRoll.shift();
      this.onset = voiced ? this.onset + 1 : 0;
      if (this.onset < this.onsetFrames) return;
      this.speaking = true;
      this.silent = 0;
      this.samples = 0;
      this.onset = 0;
      this.events.start();
      const lead = this.preRoll;
      this.preRoll = [];
      for (const chunk of lead) this.add(chunk);
      return;
    }
    this.add(frame);
    this.silent = voiced ? 0 : this.silent + 1;
    if (this.silent >= this.silenceFrames || this.samples >= this.maxSamples) this.finish();
  }

  private add(frame: Float32Array): void {
    this.batch.push(frame);
    this.batched += frame.length;
    this.samples += frame.length;
    if (this.batched >= this.chunkSamples) this.send();
  }

  private send(): void {
    if (!this.batched) return;
    const merged = new Float32Array(this.batched);
    let offset = 0;
    for (const chunk of this.batch) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    this.batch = [];
    this.batched = 0;
    this.events.audio(toPcm16(merged));
  }

  private finish(): void {
    this.send();
    this.speaking = false;
    this.silent = 0;
    this.samples = 0;
    this.events.end();
  }
}

/** 线性插值重采样到 16kHz；浏览器不支持指定 AudioContext 采样率时兜底。 */
export function resampleTo16k(input: Float32Array, rate: number): Float32Array {
  if (rate === SEGMENT_SAMPLE_RATE) return input;
  const length = Math.floor((input.length * SEGMENT_SAMPLE_RATE) / rate);
  const output = new Float32Array(length);
  const step = rate / SEGMENT_SAMPLE_RATE;
  for (let index = 0; index < length; index++) {
    const position = index * step;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const weight = position - left;
    output[index] = (input[left] ?? 0) * (1 - weight) + (input[right] ?? 0) * weight;
  }
  return output;
}
