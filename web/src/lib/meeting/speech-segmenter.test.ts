import { expect, test } from "bun:test";
import { encodeWav, resampleTo16k, SpeechSegmenter } from "./speech-segmenter";

const tone = (ms: number, amplitude = 0.2) =>
  Float32Array.from({ length: (16_000 * ms) / 1000 }, (_, index) => amplitude * Math.sin(index / 5));
const silence = (ms: number) => new Float32Array((16_000 * ms) / 1000);

test("一句话后停顿即切段，段首保留少量静音", () => {
  const out: Float32Array[] = [];
  const segmenter = new SpeechSegmenter((segment) => out.push(segment));
  segmenter.push(silence(1_000));
  segmenter.push(tone(1_200));
  expect(out).toHaveLength(0);
  segmenter.push(silence(800));
  expect(out).toHaveLength(1);
  const ms = (out[0]!.length / 16_000) * 1000;
  expect(ms).toBeGreaterThanOrEqual(1_200 + 700);
  expect(ms).toBeLessThanOrEqual(1_200 + 700 + 260);
});

test("持续发言满 10 秒强制切段", () => {
  const out: Float32Array[] = [];
  const segmenter = new SpeechSegmenter((segment) => out.push(segment));
  segmenter.push(tone(25_000));
  expect(out).toHaveLength(2);
  expect(out.every((segment) => segment.length <= 16_000 * 10)).toBe(true);
  segmenter.flush();
  expect(out).toHaveLength(3);
});

test("咳嗽之类太短的声音和纯静音不上传", () => {
  const out: Float32Array[] = [];
  const segmenter = new SpeechSegmenter((segment) => out.push(segment));
  segmenter.push(silence(3_000));
  segmenter.push(tone(200));
  segmenter.push(silence(1_000));
  segmenter.flush();
  expect(out).toHaveLength(0);
});

test("任意大小的输入块都按帧处理", () => {
  const out: Float32Array[] = [];
  const segmenter = new SpeechSegmenter((segment) => out.push(segment));
  const audio = new Float32Array([...tone(1_000), ...silence(1_000)]);
  for (let offset = 0; offset < audio.length; offset += 128) segmenter.push(audio.slice(offset, offset + 128));
  expect(out).toHaveLength(1);
});

test("重采样与 WAV 编码符合服务端校验格式", () => {
  expect(resampleTo16k(new Float32Array(48_000), 48_000)).toHaveLength(16_000);
  const input = new Float32Array(16_000);
  expect(resampleTo16k(input, 16_000)).toBe(input);
  const wav = encodeWav(Float32Array.from([0, 1, -1, 2]));
  const view = new DataView(wav.buffer);
  expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
  expect(view.getUint32(24, true)).toBe(16_000);
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint16(34, true)).toBe(16);
  expect(view.getUint32(40, true)).toBe(8);
  expect(wav.length).toBe(52);
  expect(view.getInt16(46, true)).toBe(0x7fff);
  expect(view.getInt16(48, true)).toBe(-0x8000);
  expect(view.getInt16(50, true)).toBe(0x7fff);
});
