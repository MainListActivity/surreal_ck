import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const rgb = (hex: string) => [0, 2, 4].map(index => Number.parseInt(hex.slice(index, index + 2), 16));
const luminance = (channels: number[]) => channels.map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4).reduce((sum, n, index) => sum + n * [.2126, .7152, .0722][index], 0);

test("中英文共享首页卡片序号的大字对比度至少为 3:1", () => {
  const source = readFileSync(new URL("../src/components/HomeView.astro", import.meta.url), "utf8");
  const background = source.match(/\.capability-card \{[^}]*background: #([0-9a-f]{6})/i);
  const foreground = source.match(/\.card-index \{[^}]*color: rgba\((\d+), (\d+), (\d+), ([.\d]+)\)/);
  expect(background).not.toBeNull();
  expect(foreground).not.toBeNull();
  const bg = rgb(background![1]);
  const alpha = Number(foreground![4]);
  const fg = foreground!.slice(1, 4).map((value, index) => Number(value) * alpha + bg[index] * (1 - alpha));
  expect((luminance(bg) + .05) / (luminance(fg) + .05)).toBeGreaterThanOrEqual(3);
  for (const file of ["../src/pages/index.astro", "../src/pages/zh/index.astro"]) {
    expect(readFileSync(new URL(file, import.meta.url), "utf8")).toContain("HomeView");
  }
});
