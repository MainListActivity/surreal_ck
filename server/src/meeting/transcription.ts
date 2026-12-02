/**
 * 会议实时转写：主持人浏览器按发言人切出的短音频段（16kHz 单声道 16 位 WAV）由这里转给
 * OpenAI 兼容网关（Magpie）上支持音频输入的模型，返回文字。音频不落盘、不入证据账本；
 * 文字只在会议房间内存里保留最近若干段，供参会人实时查看，会议结束即清空。
 */
import { HttpError } from "../http-error";

export const TRANSCRIPT_SAMPLE_RATE = 16_000;
export const TRANSCRIPT_MIN_MS = 400;
export const TRANSCRIPT_MAX_MS = 15_000;
/** 15 秒 16kHz 16 位单声道 PCM 加 44 字节头。 */
export const TRANSCRIPT_MAX_BYTES = 44 + TRANSCRIPT_SAMPLE_RATE * 2 * (TRANSCRIPT_MAX_MS / 1000);
const MAX_SEGMENTS = 400;
const MAX_TEXT = 2_000;
const REQUEST_TIMEOUT_MS = 25_000;

export type TranscriptSegment = { seq: number; speaker: string; text: string; at: number };

export type TranscriberConfig = { baseUrl: string; apiKey: string; model: string };

const PROMPT = "这是会议中一位发言人的一段录音。请逐字转写为简体中文文字，保留数字、金额与专有名词，"
  + "不要总结、不要加说明或标点以外的符号。若没有清晰的人声，只输出空字符串。";

/** 只接受本应用客户端生成的 PCM WAV：16kHz、单声道、16 位，时长在 0.4–15 秒之间。 */
export function validateTranscriptWav(bytes: Uint8Array): { durationMs: number } {
  const invalid = () => new HttpError(400, "meeting-transcript-audio-invalid", "音频格式无效");
  if (bytes.byteLength < 44 || bytes.byteLength > TRANSCRIPT_MAX_BYTES) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || tag(12) !== "fmt " || tag(36) !== "data") throw invalid();
  const format = view.getUint16(20, true);
  const channels = view.getUint16(22, true);
  const rate = view.getUint32(24, true);
  const bits = view.getUint16(34, true);
  const dataBytes = view.getUint32(40, true);
  if (format !== 1 || channels !== 1 || rate !== TRANSCRIPT_SAMPLE_RATE || bits !== 16) throw invalid();
  if (dataBytes !== bytes.byteLength - 44 || dataBytes % 2 !== 0) throw invalid();
  const durationMs = (dataBytes / 2 / TRANSCRIPT_SAMPLE_RATE) * 1000;
  if (durationMs < TRANSCRIPT_MIN_MS || durationMs > TRANSCRIPT_MAX_MS) throw invalid();
  return { durationMs };
}

/** 模型偶尔会回「（无）」「无人声」之类占位或包一层引号；统一清理成纯文本，空即丢弃。 */
export function cleanTranscriptText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let text = raw.trim().replace(/^```[a-z]*\s*|\s*```$/giu, "").trim();
  text = text.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/gu, "").trim();
  if (/^[（(]?(?:无|无内容|无人声|没有(?:清晰的)?人声|静音|空|空字符串|silence|no speech)[）)]?[。.]?$/iu.test(text)) return "";
  return text.slice(0, MAX_TEXT);
}

export type TranscribeFetch = (input: string, init: RequestInit) => Promise<Response>;

export async function transcribeWav(
  config: TranscriberConfig,
  wav: Uint8Array,
  fetcher: TranscribeFetch = fetch,
): Promise<string> {
  // 用 503 而非 502：Cloudflare 会把源站 502 换成自己的错误页，前端拿不到可读原因。
  const unavailable = (reason: string) => {
    console.warn("[meeting-transcript] upstream failed", { model: config.model, reason });
    return new HttpError(503, "meeting-transcript-upstream", `转写服务暂不可用（${reason}），请稍后重试`);
  };
  let response: Response;
  try {
    response = await fetcher(`${config.baseUrl.replace(/\/+$/u, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            { type: "input_audio", input_audio: { data: Buffer.from(wav).toString("base64"), format: "wav" } },
          ],
        }],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw unavailable(error instanceof Error && error.name === "TimeoutError" ? "上游超时" : "网络错误");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw unavailable(`上游 ${response.status}`);
  }
  const payload = await response.json().catch(() => undefined) as
    { choices?: { message?: { content?: unknown } }[] } | undefined;
  const content = payload?.choices?.[0]?.message?.content;
  if (content === undefined) throw unavailable("上游响应无内容");
  return cleanTranscriptText(content);
}

/** 房间内的转写文字：顺序号单调递增，只留最近 MAX_SEGMENTS 段。 */
export class RoomTranscript {
  private readonly segments: TranscriptSegment[] = [];
  private seq = 0;

  append(speaker: string, text: string, at: number): TranscriptSegment {
    const segment = { seq: ++this.seq, speaker, text, at };
    this.segments.push(segment);
    if (this.segments.length > MAX_SEGMENTS) this.segments.splice(0, this.segments.length - MAX_SEGMENTS);
    return segment;
  }

  after(seq: number): TranscriptSegment[] {
    return this.segments.filter((segment) => segment.seq > seq);
  }

  get latest(): number {
    return this.seq;
  }
}

/** 每个房间并发与每分钟段数的上限，防止一个主持页面把网关额度打满。 */
export class TranscriptLimits {
  private readonly windows = new Map<string, { inflight: number; stamps: number[] }>();

  constructor(private readonly maxInflight = 4, private readonly perMinute = 60, private readonly now = Date.now) {}

  acquire(room: string): () => void {
    const now = this.now();
    const state = this.windows.get(room) ?? { inflight: 0, stamps: [] };
    state.stamps = state.stamps.filter((stamp) => now - stamp < 60_000);
    if (state.inflight >= this.maxInflight || state.stamps.length >= this.perMinute) {
      throw new HttpError(429, "meeting-transcript-busy", "转写请求过于频繁，请稍候");
    }
    state.inflight++;
    state.stamps.push(now);
    this.windows.set(room, state);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.inflight--;
      if (state.inflight === 0 && state.stamps.every((stamp) => this.now() - stamp >= 60_000)) this.windows.delete(room);
    };
  }
}
