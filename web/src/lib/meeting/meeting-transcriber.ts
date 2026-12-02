/**
 * 主持人浏览器上的会议转写器：为每位发言人的音轨（含自己的麦克风）各挂一个采集节点，
 * 本地切段后逐段上传；同一发言人的段按顺序串行上传，不同发言人之间并行。
 * 只在主持人开启转写时运行；音频不在本地保存。
 */
import { encodeWav, resampleTo16k, SEGMENT_SAMPLE_RATE, SpeechSegmenter } from "./speech-segmenter";

export type TranscriberUpload = (speaker: string, wav: Blob) => Promise<void>;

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

type Tap = { track: MediaStreamTrack; source: MediaStreamAudioSourceNode; node: AudioWorkletNode; segmenter: SpeechSegmenter };

export class MeetingTranscriber {
  private context?: AudioContext;
  private ready?: Promise<AudioContext>;
  private readonly taps = new Map<string, Tap>();
  private readonly queues = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly upload: TranscriberUpload, private readonly onerror: (error: unknown) => void) {}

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
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const node = new AudioWorkletNode(context, "ck-capture", { numberOfInputs: 1, numberOfOutputs: 0 });
      const segmenter = new SpeechSegmenter((segment) => this.enqueue(speaker, segment));
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        segmenter.push(resampleTo16k(event.data, context.sampleRate));
      };
      source.connect(node);
      this.taps.set(speaker, { track, source, node, segmenter });
    }
  }

  private detach(speaker: string): void {
    const tap = this.taps.get(speaker);
    if (!tap) return;
    this.taps.delete(speaker);
    tap.node.port.onmessage = null;
    tap.source.disconnect();
    tap.node.disconnect();
    tap.segmenter.flush();
  }

  private enqueue(speaker: string, segment: Float32Array): void {
    if (this.stopped) return;
    const wav = new Blob([encodeWav(segment)], { type: "audio/wav" });
    const previous = this.queues.get(speaker) ?? Promise.resolve();
    const next = previous.then(() => this.stopped ? undefined : this.upload(speaker, wav)).catch(this.onerror);
    this.queues.set(speaker, next);
    void next.finally(() => { if (this.queues.get(speaker) === next) this.queues.delete(speaker); });
  }

  /** 停止采集；关闭转写后不再上传任何音频，排队中的段一并丢弃。 */
  stop(): void {
    this.stopped = true;
    for (const speaker of [...this.taps.keys()]) this.detach(speaker);
    void (this.ready ?? Promise.resolve(undefined)).then((context) => context?.close()).catch(() => undefined);
    this.context = undefined;
  }
}
