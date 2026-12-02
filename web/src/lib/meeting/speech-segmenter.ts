/**
 * 会议实时转写的切段逻辑：输入 16kHz 单声道浮点采样，按能量判断有无人声，
 * 一句话停顿约 0.7 秒或累计满 10 秒即切出一段；人声不足 0.5 秒的段直接丢弃。
 * 纯逻辑、不依赖 Web Audio，便于单测；采集与上传在 meeting-transcriber.ts。
 */
export const SEGMENT_SAMPLE_RATE = 16_000;

export type SegmenterOptions = {
  /** 帧长（采样数），20ms。 */
  frame?: number;
  /** 判定为人声的 RMS 下限。 */
  threshold?: number;
  /** 停顿多久切段（毫秒）。 */
  silenceMs?: number;
  /** 单段最长（毫秒）。 */
  maxMs?: number;
  /** 有效人声少于此值的段丢弃（毫秒）。 */
  minVoicedMs?: number;
  /** 段首保留的静音（毫秒），避免吞掉起音。 */
  preRollMs?: number;
};

export class SpeechSegmenter {
  private readonly frame: number;
  private readonly threshold: number;
  private readonly silenceFrames: number;
  private readonly maxSamples: number;
  private readonly minVoicedFrames: number;
  private readonly preRollFrames: number;
  private pending = new Float32Array(0);
  private preRoll: Float32Array[] = [];
  private chunks: Float32Array[] = [];
  private samples = 0;
  private voiced = 0;
  private silent = 0;

  constructor(private readonly emit: (segment: Float32Array) => void, options: SegmenterOptions = {}) {
    this.frame = options.frame ?? 320;
    this.threshold = options.threshold ?? 0.012;
    const frameMs = (this.frame / SEGMENT_SAMPLE_RATE) * 1000;
    this.silenceFrames = Math.ceil((options.silenceMs ?? 700) / frameMs);
    this.maxSamples = Math.floor(((options.maxMs ?? 10_000) / 1000) * SEGMENT_SAMPLE_RATE);
    this.minVoicedFrames = Math.ceil((options.minVoicedMs ?? 500) / frameMs);
    this.preRollFrames = Math.ceil((options.preRollMs ?? 200) / frameMs);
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

  /** 结束采集时把未切完的段送出。 */
  flush(): void {
    this.cut();
    this.pending = new Float32Array(0);
    this.preRoll = [];
  }

  private pushFrame(frame: Float32Array): void {
    let sum = 0;
    for (const value of frame) sum += value * value;
    const speaking = Math.sqrt(sum / frame.length) >= this.threshold;
    if (!this.chunks.length) {
      if (!speaking) {
        this.preRoll.push(frame);
        if (this.preRoll.length > this.preRollFrames) this.preRoll.shift();
        return;
      }
      this.chunks = this.preRoll;
      this.samples = this.preRoll.reduce((total, chunk) => total + chunk.length, 0);
      this.preRoll = [];
    }
    this.chunks.push(frame);
    this.samples += frame.length;
    if (speaking) {
      this.voiced++;
      this.silent = 0;
    } else {
      this.silent++;
    }
    if (this.silent >= this.silenceFrames || this.samples >= this.maxSamples) this.cut();
  }

  private cut(): void {
    const enough = this.voiced >= this.minVoicedFrames;
    const chunks = this.chunks;
    const total = this.samples;
    this.chunks = [];
    this.samples = 0;
    this.voiced = 0;
    this.silent = 0;
    if (!enough || !chunks.length) return;
    const segment = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      segment.set(chunk, offset);
      offset += chunk.length;
    }
    this.emit(segment);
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

/** 16 位 PCM 单声道 WAV。 */
export function encodeWav(samples: Float32Array, rate = SEGMENT_SAMPLE_RATE): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const write = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i); };
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((value, index) => {
    const clamped = Math.max(-1, Math.min(1, value));
    view.setInt16(44 + index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  });
  return bytes;
}
