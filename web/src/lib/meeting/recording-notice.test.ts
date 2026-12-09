import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import { recordingNotice } from "./recording-notice";

Bun.plugin({
  name: "recording-indicator-test",
  setup(build) {
    build.onLoad({ filter: /\/RecordingIndicator\.svelte$/u }, ({ path }) => ({
      contents: compile(readFileSync(path, "utf8"), { generate: "server", filename: path }).js.code, loader: "js",
    }));
  },
});
test("公告只接受已知服务端状态，空或未知元数据不改变显示", () => {
  for (const state of ["active", "interrupted", "stopped"]) expect(recordingNotice(JSON.stringify({ recording: state }))).toBe(state);
  for (const metadata of [undefined, "", "bad", "null", "{}", '{"recording":"other"}']) expect(recordingNotice(metadata)).toBeUndefined();
});
test("实际录制组件：开启常驻提示、中断告警替换正常提示，关闭无标识", async () => {
  const { default: component } = await import("../../features/meeting/RecordingIndicator.svelte");
  const view = (active: boolean, interrupted: boolean) => render(component, { props: {
    active, interrupted, activeLabel: "本场正在录制", interruptedLabel: "录制已中断",
  } }).body;
  expect(view(true, false)).toContain('role="status"');
  expect(view(true, false)).toContain("本场正在录制");
  expect(view(true, true)).toContain('role="alert"');
  expect(view(true, true)).not.toContain("本场正在录制");
  expect(view(false, false)).not.toContain("<p");
});
