/**
 * 会议实时转写的房间内文字：主持人浏览器把每位发言人的 16kHz PCM 流经 WebSocket 送到服务端，
 * 服务端直连 OpenAI / Google 的流式转写（见 transcribe-providers.ts、transcribe-stream.ts），
 * 中间结果与定稿写到这里。音频不落盘、不入证据账本；文字只在会议房间内存里保留最近若干段，
 * 供参会人实时查看，会议结束即清空。
 */
const MAX_SEGMENTS = 2_000;
const MAX_TEXT = 2_000;
const MAX_LIVE_TEXT = 600;

export type TranscriptSegment = { seq: number; speaker: string; text: string; at: number; speakerId?: string };
export type TranscriptLive = { speaker: string; text: string; at: number };

/** 模型偶尔会回「（无）」「无人声」之类占位或包一层引号；统一清理成纯文本，空即丢弃。 */
/** 流式转写在汉字之间偶尔夹空格（如「债 权」），中文之间的空白一律去掉，英文单词间保留。 */
const CJK_GAP = /(?<=[\p{Script=Han}\u3000-\u303f\uff00-\uffef])\s+(?=[\p{Script=Han}\u3000-\u303f\uff00-\uffef])/gu;

export function joinCjkSpaces(text: string): string {
  return text.replace(CJK_GAP, "");
}

export function cleanTranscriptText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let text = joinCjkSpaces(raw.trim()).replace(/^```[a-z]*\s*|\s*```$/giu, "").trim();
  text = text.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/gu, "").trim();
  if (/^[（(]?(?:无|无内容|无人声|没有(?:清晰的)?人声|静音|空|空字符串|silence|no speech)[）)]?[。.]?$/iu.test(text)) return "";
  return text.slice(0, MAX_TEXT);
}

/** 房间内的转写文字：定稿顺序号单调递增，只留最近 MAX_SEGMENTS 段；每位发言人另有一条未定稿的实时文字。 */
export class RoomTranscript {
  private readonly segments: TranscriptSegment[] = [];
  private readonly live = new Map<string, TranscriptLive>();
  private seq = 0;

  /** 重启收养的房间不恢复文字本体（不落盘契约），但顺序号接续——
   * 否则在会各方已持有的前段与重启后新段序号重叠，增量同步会错乱。 */
  seedSeq(seq: number): void {
    this.seq = Math.max(this.seq, seq);
  }

  /** speakerId 为参会人 identity，供主持人端持久化「谁说了什么」。 */
  append(speaker: string, text: string, at: number, speakerId?: string): TranscriptSegment {
    const segment: TranscriptSegment = { seq: ++this.seq, speaker, text, at, ...(speakerId ? { speakerId } : {}) };
    this.segments.push(segment);
    if (this.segments.length > MAX_SEGMENTS) this.segments.splice(0, this.segments.length - MAX_SEGMENTS);
    return segment;
  }

  /** key 为发言人 identity；text 为空即清除。 */
  setLive(key: string, speaker: string, text: string, at: number): void {
    const clean = joinCjkSpaces(text.trim());
    if (!clean) {
      this.live.delete(key);
      return;
    }
    const started = this.live.get(key)?.at ?? at;
    this.live.set(key, { speaker, text: clean.length > MAX_LIVE_TEXT ? `…${clean.slice(-MAX_LIVE_TEXT)}` : clean, at: started });
  }

  clearLive(): void {
    this.live.clear();
  }

  liveText(): TranscriptLive[] {
    return [...this.live.values()].sort((a, b) => a.at - b.at);
  }

  after(seq: number): TranscriptSegment[] {
    return this.segments.filter((segment) => segment.seq > seq);
  }

  get latest(): number {
    return this.seq;
  }
}
