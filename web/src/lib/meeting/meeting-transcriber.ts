/**
 * 主持人浏览器上的会议转写器：为每位发言人的音轨（含自己的麦克风）各挂一个采集节点，
 * 经语音闸门边说边把 16kHz PCM 送进转写音频流（transcript-socket.ts），服务端再直连转写提供方。
 * 只在主持人开启转写时运行；音频不在本地保存。
 */
import { resampleTo16k, SEGMENT_SAMPLE_RATE, SpeechGate } from "./speech-segmenter";

/** 音频流的发送端：按槽位号复用，最多 64 位发言人。 */
export type TranscriptSink = {
  speaker(slot: number, id: string): void;
  start(slot: number): void;
  audio(slot: number, pcm: Int16Array): void;
  end(slot: number): void;
  leave(slot: number): void;
};

export const MAX_TRANSCRIPT_SLOTS = 64;

const WORKLET = `
class CkCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor("ck-capture", CkCapture);
`;

type Tap = { slot: number; track: MediaStreamTrack; source: MediaStreamAudioSourceNode; node: AudioWorkletNode; gate: SpeechGate };

export class MeetingTranscriber {
  private context?: AudioContext;
  private ready?: Promise<AudioContext>;
  private readonly taps = new Map<string, Tap>();
  private stopped = false;

  constructor(private readonly sink: TranscriptSink) {}

  private start(): Promise<AudioContext> {
    this.ready ??= (async () => {
      let context: AudioContext;
      try { context = new AudioContext({ sampleRate: SEGMENT_SAMPLE_RATE }); }
      catch { context = new AudioContext(); }
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
      try { await context.audioWorklet.addModule(url); }
      finally { URL.revokeObjectURL(url); }
      if (context.state === "suspended") await context.resume().catch(() => undefined);
      this.context = context;
      return context;
    })();
    return this.ready;
  }

  /** 已登记的发言人（重连音频流后用来重新声明槽位）。 */
  speakers(): { slot: number; id: string }[] {
    return [...this.taps].map(([id, tap]) => ({ slot: tap.slot, id }));
  }

  private freeSlot(): number | undefined {
    const used = new Set([...this.taps.values()].map((tap) => tap.slot));
    for (let slot = 0; slot < MAX_TRANSCRIPT_SLOTS; slot++) if (!used.has(slot)) return slot;
    return undefined;
  }

  /** speaker 为 LiveKit 参会人 identity；同一 identity 换轨时替换旧采集。 */
  async sync(tracks: { speaker: string; track: MediaStreamTrack }[]): Promise<void> {
    if (this.stopped) return;
    const wanted = new Map(tracks.filter(({ track }) => track.readyState === "live").map((item) => [item.speaker, item.track]));
    for (const [speaker, tap] of this.taps) {
      if (wanted.get(speaker) !== tap.track) this.detach(speaker);
    }
    const missing = [...wanted].filter(([speaker]) => !this.taps.has(speaker));
    if (!missing.length) return;
    const context = await this.start();
    if (this.stopped) return;
    for (const [speaker, track] of missing) {
      if (this.taps.has(speaker)) continue;
      const slot = this.freeSlot();
      if (slot === undefined) return;
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const node = new AudioWorkletNode(context, "ck-capture", { numberOfInputs: 1, numberOfOutputs: 0 });
      const gate = new SpeechGate({
        start: () => this.sink.start(slot),
        audio: (pcm) => this.sink.audio(slot, pcm),
        end: () => this.sink.end(slot),
      });
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        gate.push(resampleTo16k(event.data, context.sampleRate));
      };
      source.connect(node);
      this.taps.set(speaker, { slot, track, source, node, gate });
      this.sink.speaker(slot, speaker);
    }
  }

  private detach(speaker: string): void {
    const tap = this.taps.get(speaker);
    if (!tap) return;
    this.taps.delete(speaker);
    tap.node.port.onmessage = null;
    tap.source.disconnect();
    tap.node.disconnect();
    tap.gate.flush();
    this.sink.leave(tap.slot);
  }

  /** 停止采集；关闭转写后不再送出任何音频。 */
  stop(): void {
    if (this.stopped) return;
    for (const speaker of [...this.taps.keys()]) this.detach(speaker);
    this.stopped = true;
    void (this.ready ?? Promise.resolve(undefined)).then((context) => context?.close()).catch(() => undefined);
    this.context = undefined;
  }
}
