/**
 * 本地麦克风音量指示：让参会人确认自己的声音确实送出去了。只在浏览器本地计算，不上传、不保存。
 */

/** 一段采样的音量（0–1）：均方根放大后截断，正常说话约 0.2–0.8。 */
export function micLevel(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.min(1, Math.sqrt(sum / samples.length) * 6);
}

/** 每 100ms 回调一次当前音量；返回停止函数。 */
export function watchMicLevel(
  track: MediaStreamTrack,
  onlevel: (level: number) => void,
  createContext: () => AudioContext = () => new AudioContext(),
): () => void {
  const context = createContext();
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  void context.resume().catch(() => undefined);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(data);
    onlevel(micLevel(data));
  }, 100);
  return () => {
    clearInterval(timer);
    source.disconnect();
    void context.close().catch(() => undefined);
    onlevel(0);
  };
}
