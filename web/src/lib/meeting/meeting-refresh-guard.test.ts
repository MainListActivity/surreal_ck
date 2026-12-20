import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { requestRefresh } from "../runtime-update";
import { MeetingNoteRecorder, type RecorderStore } from "./meeting-note-recorder";
import {
  createMeetingLeaveGuard, leaveGuardListening, MEETING_REFRESH_BUSY_SELECTOR, refreshBusyAttribute,
} from "./meeting-refresh-guard";
import type { UtteranceInput } from "./meeting-notes";

function setup() {
  const win = new Window();
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window: win, document: win.document });
  const counts = { confirms: 0, alerts: 0, reloads: 0 };
  win.confirm = () => { counts.confirms++; return false; };
  win.alert = () => { counts.alerts++; };
  win.location.reload = () => { counts.reloads++; };
  const root = win.document.createElement("div");
  win.document.body.append(root);
  const target = win as unknown as Window;
  const setBusy = (active: boolean) => {
    const value = refreshBusyAttribute(active);
    if (value) root.setAttribute("data-refresh-busy", value);
    else root.removeAttribute("data-refresh-busy");
  };
  const unload = () => {
    const event = new win.Event("beforeunload", { cancelable: true });
    win.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const restore = () => Object.assign(globalThis, previous);
  return { win, root, counts, target, setBusy, unload, restore };
}

const segment = (seq: number): UtteranceInput => ({ seq, speakerId: "PA_host", speaker: "主持人", text: "句" + seq, at: 1_000 + seq });

function store(options: { failSaves?: number; gate?: Promise<void> } = {}) {
  let failSaves = options.failSaves ?? 0;
  const saved: number[] = [];
  const impl: RecorderStore = {
    open: async () => [],
    save: async (_room, segments) => {
      if (options.gate) await options.gate;
      if (failSaves > 0) { failSaves--; throw new Error("network"); }
      saved.push(...segments.map((item) => item.seq));
    },
    update: async () => undefined,
    minutes: async () => undefined,
  };
  return { impl, saved };
}

test("会议或转写进行中：根元素带 data-refresh-busy=true，更新提示栏的刷新被拦下，不弹确认也不重载", () => {
  const env = setup();
  try {
    env.setBusy(true);
    expect(env.win.document.querySelector(MEETING_REFRESH_BUSY_SELECTOR)).toBe(env.root as unknown as Element);
    requestRefresh();
    expect([env.counts.alerts, env.counts.confirms, env.counts.reloads]).toEqual([1, 0, 0]);
  } finally { env.restore(); }
});

test("会议结束且转写停止后：标记移除，更新提示栏恢复原来的确认刷新", () => {
  const env = setup();
  try {
    env.setBusy(true);
    env.setBusy(false);
    expect(env.root.hasAttribute("data-refresh-busy")).toBe(false);
    requestRefresh();
    expect([env.counts.alerts, env.counts.confirms]).toEqual([0, 1]);
  } finally { env.restore(); }
});

test("还有没写入的会议记录时关闭或刷新页面会提醒；全部写入后不再提醒", async () => {
  const env = setup();
  try {
    const guard = createMeetingLeaveGuard(env.target);
    const pending: boolean[] = [];
    const fake = store();
    const recorder = new MeetingNoteRecorder({
      room: "r1", kind: "private", title: "t", store: fake.impl, onstatus: () => undefined,
      onpending: (value) => { pending.push(value); guard.set(value); },
    });
    expect(env.unload()).toBe(false);
    recorder.add([segment(1)]);
    expect(recorder.unwritten).toBe(true);
    expect(env.unload()).toBe(true);
    await recorder.flush();
    expect(recorder.unwritten).toBe(false);
    expect(env.unload()).toBe(false);
    expect(leaveGuardListening(env.target)).toBe(false);
    expect(pending).toEqual([true, false]);
    guard.dispose();
  } finally { env.restore(); }
});

test("写入进行中也算没写入：保存在途时提醒，落库后解除", async () => {
  const env = setup();
  try {
    const guard = createMeetingLeaveGuard(env.target);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = store({ gate });
    const recorder = new MeetingNoteRecorder({
      room: "r1", kind: "roster", title: "t", store: fake.impl, onstatus: () => undefined,
      onpending: (value) => guard.set(value),
    });
    recorder.add([segment(1)]);
    await Promise.resolve();
    expect(env.unload()).toBe(true);
    release();
    await recorder.flush();
    expect(fake.saved).toEqual([1]);
    expect(env.unload()).toBe(false);
    guard.dispose();
  } finally { env.restore(); }
});

test("写入失败后记录留在队列、提醒保持；重试成功写完队列后提醒解除", async () => {
  const env = setup();
  try {
    const guard = createMeetingLeaveGuard(env.target);
    const fake = store({ failSaves: 1 });
    const recorder = new MeetingNoteRecorder({
      room: "r1", kind: "private", title: "t", store: fake.impl, onstatus: () => undefined,
      onpending: (value) => guard.set(value),
    });
    recorder.add([segment(1), segment(2)]);
    await recorder.flush();
    expect(recorder.pending).toBe(2);
    expect(recorder.unwritten).toBe(true);
    expect(env.unload()).toBe(true);
    // 失败后即使再检查一次也不会提前解除。
    expect(env.unload()).toBe(true);
    await recorder.flush();
    expect(recorder.pending).toBe(0);
    expect(fake.saved).toEqual([1, 2]);
    expect(recorder.unwritten).toBe(false);
    expect(env.unload()).toBe(false);
    expect(leaveGuardListening(env.target)).toBe(false);
    guard.dispose();
  } finally { env.restore(); }
});

test("多个会议组件同时登记时，任一仍有未写入记录就保持提醒；组件卸载撤销自己的登记", () => {
  const env = setup();
  try {
    const a = createMeetingLeaveGuard(env.target);
    const b = createMeetingLeaveGuard(env.target);
    a.set(true);
    b.set(true);
    a.set(false);
    expect(env.unload()).toBe(true);
    b.dispose();
    expect(env.unload()).toBe(false);
    a.set(true);
    expect(env.unload()).toBe(true);
    a.dispose();
    expect(env.unload()).toBe(false);
  } finally { env.restore(); }
});

test("会议页面接入既有 data-refresh-busy 与离开提醒，且不新增自定义提示文案", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const priv = read("../../features/meeting/PrivateMeeting.svelte");
  expect(priv).toContain('data-refresh-busy={refreshBusyAttribute(refreshBusy)}');
  expect(priv).toContain('const refreshBusy = $derived(status !== "idle" || transcribing || transcriptStarting);');
  expect(priv).toContain("$effect(() => { leaveGuard.set(notesUnwritten); });");
  expect(priv).toContain("leaveGuard.dispose();");
  const markers: [string, string][] = [
    ["MeetingScreen.svelte", 'data-refresh-busy={refreshBusyAttribute(stage === "room")}'],
    ["GuestMeetingScreen.svelte", 'data-refresh-busy={refreshBusyAttribute(stage === "live")}'],
    ["RosterMeetingScreen.svelte", "data-refresh-busy={refreshBusyAttribute("],
    ["MeetingNotes.svelte", "leaveGuard.set(metaDirty || busy)"],
    ["RosterMeetingRecords.svelte", "leaveGuard.set(recordsUnsaved || archiveBusy || offlineSaving)"],
  ];
  for (const [file, marker] of markers) {
    expect(read("../../features/meeting/" + file)).toContain(marker);
  }
});
