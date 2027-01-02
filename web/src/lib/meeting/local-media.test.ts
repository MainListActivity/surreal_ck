import { describe, expect, test } from "bun:test";
import { classifyDeviceError, deviceErrorText, LocalMedia, type MediaDevicesLike } from "./local-media";

class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  contentHint = "";
  constructor(readonly kind: "audio" | "video") {
    super();
  }
  stop() {
    this.readyState = "ended";
  }
}

function stream(...tracks: FakeTrack[]) {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  } as unknown as MediaStream;
}

function denied(): never {
  throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
}

describe("本地设备生命周期", () => {
  test("摄像头被拒绝不影响麦克风，stopAll 停止全部轨道", async () => {
    const opened: FakeTrack[] = [];
    const devices: MediaDevicesLike = {
      async getUserMedia(constraints) {
        if (constraints?.video) denied();
        const track = new FakeTrack("audio");
        opened.push(track);
        return stream(track);
      },
      async getDisplayMedia() {
        const track = new FakeTrack("video");
        opened.push(track);
        return stream(track);
      },
    };
    const media = new LocalMedia(devices);
    const changes: Array<[string, boolean]> = [];
    media.subscribe((source, track) => changes.push([source, track !== null]));
    expect(await media.start("camera")).toBe("denied");
    expect(await media.start("microphone")).toBeNull();
    expect(await media.start("screen")).toBeNull();
    expect(media.has("camera")).toBe(false);
    media.stopAll();
    expect(opened.every((t) => t.readyState === "ended")).toBe(true);
    expect(media.has("microphone") || media.has("screen")).toBe(false);
    expect(changes).toEqual([
      ["microphone", true],
      ["screen", true],
      ["microphone", false],
      ["screen", false],
    ]);
  });

  test("用户在浏览器控件里停止共享时同步移除", async () => {
    const track = new FakeTrack("video");
    const media = new LocalMedia({ getUserMedia: async () => stream(), getDisplayMedia: async () => stream(track) });
    await media.start("screen");
    track.dispatchEvent(new Event("ended"));
    expect(media.has("screen")).toBe(false);
  });

  test("设备错误分类", () => {
    expect(classifyDeviceError({ name: "NotFoundError" })).toBe("not-found");
    expect(classifyDeviceError({ name: "NotReadableError" })).toBe("busy");
    expect(classifyDeviceError(new Error("x"))).toBe("unknown");
  });
});

test("开麦失败提示按原因区分：没有设备不再提示检查权限", () => {
  const failure = (name: string) => Object.assign(new Error(name), { name });
  expect(deviceErrorText(failure("NotFoundError"), "麦克风")).toContain("没有检测到可用的麦克风");
  expect(deviceErrorText(failure("NotFoundError"), "麦克风")).not.toContain("权限");
  expect(deviceErrorText(failure("NotAllowedError"), "麦克风")).toContain("浏览器没有允许使用麦克风");
  expect(deviceErrorText(failure("NotReadableError"), "摄像头")).toContain("被其他应用占用");
  expect(deviceErrorText(new Error("publish denied"), "屏幕共享")).toContain("主持人是否已允许");
});

test("交接确认等候未完成的设备权限请求，后来获得的轨道立即停止", async () => {
  let resolve!: (s: MediaStream) => void;
  const media = new LocalMedia({ getUserMedia: () => new Promise(r => { resolve = r; }) });
  const start = media.start("camera");
  let ready = false;
  const release = media.releaseForHandoff().then(() => { ready = true; });
  await Promise.resolve();
  expect(ready).toBe(false);
  const late = new FakeTrack("video");
  resolve(stream(late)); await Promise.all([start, release]);
  expect(late.readyState).toBe("ended");
  expect(media.has("camera")).toBe(false);
});

test("短时暂停只恢复原轨，长期失联停止采集且迟到的设备许可不能开麦", async () => {
  let resolve!: (value: MediaStream) => void;
  const media = new LocalMedia({ getUserMedia: () => new Promise(r => { resolve = r; }) });
  const first = new FakeTrack("audio");
  const open = media.start("microphone");
  resolve(stream(first));
  await open;
  media.setAudioState("paused");
  expect(media.track("microphone")?.enabled).toBe(false);
  media.setAudioState("active");
  expect(media.track("microphone")?.enabled).toBe(true);
  media.setAudioState("stopped");
  media.setAudioState("active");
  expect(first.readyState).toBe("ended");
  expect(media.has("microphone")).toBe(false);
  const pending = media.start("microphone");
  media.setAudioState("stopped");
  media.setAudioState("active");
  const late = new FakeTrack("audio");
  resolve(stream(late));
  await pending;
  expect(late.readyState).toBe("ended");
  expect(media.has("microphone")).toBe(false);
});
