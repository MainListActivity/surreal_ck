import { expect, test } from "bun:test";
import { resampleTo16k, SpeechGate, toPcm16 } from "./speech-segmenter";

const tone = (ms: number, amplitude = 0.2) =>
  Float32Array.from({ length: (16_000 * ms) / 1000 }, (_, index) => amplitude * Math.sin(index / 5));
const silence = (ms: number) => new Float32Array((16_000 * ms) / 1000);

function record() {
  const log: string[] = [];
  let samples = 0;
  const gate = new SpeechGate({
    start: () => log.push("start"),
    audio: (pcm) => { samples += pcm.length; log.push("audio"); },
    end: () => log.push("end"),
  });
  return { gate, log, samples: () => samples };
}

test("静音不送音频；开口后边说边按块送出，停顿后结束这一句", () => {
  const { gate, log, samples } = record();
  gate.push(silence(1_000));
  expect(log).toEqual([]);
  gate.push(tone(1_000));
  expect(log[0]).toBe("start");
  expect(log.filter((item) => item === "audio").length).toBeGreaterThanOrEqual(10);
  expect(log).not.toContain("end");
  gate.push(silence(800));
  expect(log.at(-1)).toBe("end");
  // 一句话 = 起音前静音 + 1 秒人声 + 0.7 秒停顿。
  const ms = (samples() / 16_000) * 1000;
  expect(ms).toBeGreaterThanOrEqual(1_000 + 700);
  expect(ms).toBeLessThanOrEqual(1_000 + 700 + 400);
  gate.push(silence(2_000));
  expect(log.filter((item) => item === "end")).toHaveLength(1);
});

test("短促噪声不算开口，持续发言满 30 秒强制断句", () => {
  const { gate, log } = record();
  gate.push(tone(40));
  gate.push(silence(500));
  expect(log).toEqual([]);
  gate.push(tone(65_000));
  expect(log.filter((item) => item === "start")).toHaveLength(3);
  expect(log.filter((item) => item === "end")).toHaveLength(2);
  gate.flush();
  expect(log.at(-1)).toBe("end");
});

test("浮点采样转 16 位 PCM 并限幅", () => {
  expect([...toPcm16(Float32Array.from([0, 1, -1, 2, -2]))]).toEqual([0, 32767, -32768, 32767, -32768]);
});

test("重采样到 16kHz", () => {
  expect(resampleTo16k(new Float32Array(480), 48_000)).toHaveLength(160);
  const same = new Float32Array(10);
  expect(resampleTo16k(same, 16_000)).toBe(same);
});
