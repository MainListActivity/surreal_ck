import { expect, mock, spyOn, test } from "bun:test";
import { createAdaptivePoller } from "./adaptive-poller";

class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";

  setVisibility(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

class FakeWindow extends EventTarget {
  now = 0;
  nextId = 0;
  timers = new Map<number, { at: number; callback: () => void }>();

  setTimeout(callback: () => void, delay: number) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + delay, callback });
    return id;
  }

  clearTimeout(id: number) {
    this.timers.delete(id);
  }

  online() {
    this.dispatchEvent(new Event("online"));
  }

  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.timers].sort(([, left], [, right]) => left.at - right.at)[0];
      if (!next || next[1].at > end) break;
      const [id, { at, callback }] = next;
      this.now = at;
      this.timers.delete(id);
      callback();
      await Promise.resolve();
    }
    this.now = end;
  }
}

function fixture(refresh: () => Promise<unknown> = mock(async () => {}), getIntervalMs: () => number | null = () => 1_000) {
  const document = new FakeDocument();
  const window = new FakeWindow();
  const poller = createAdaptivePoller({ refresh, getIntervalMs }, { document, window });
  return { poller, document, window, refresh };
}

test("隐藏立即清除定时器，恢复前台与上线事件合并为一次刷新", async () => {
  const { poller, window, document, refresh } = fixture();
  poller.nudge();
  await window.advance(0);
  expect(refresh).toHaveBeenCalledTimes(1);
  await window.advance(500);
  document.setVisibility("hidden");
  expect(window.timers.size).toBe(0);
  window.online();
  await window.advance(20_000);
  expect(refresh).toHaveBeenCalledTimes(1);

  document.setVisibility("visible");
  window.online();
  await window.advance(0);
  expect(refresh).toHaveBeenCalledTimes(2);
  await window.advance(999);
  expect(refresh).toHaveBeenCalledTimes(2);
  await window.advance(1);
  expect(refresh).toHaveBeenCalledTimes(3);

  window.online();
  await window.advance(0);
  expect(refresh).toHaveBeenCalledTimes(4);
});

test("请求尚未完成时不会并发，连续显式刷新只保留一次后续请求", async () => {
  let finish!: () => void;
  const request = new Promise<void>((resolve) => { finish = resolve; });
  const refresh = mock(async () => {}).mockImplementationOnce(() => request);
  const { poller, window, document } = fixture(refresh);
  poller.nudge();
  await window.advance(0);
  window.online();
  document.setVisibility("hidden");
  document.setVisibility("visible");
  poller.nudge();
  poller.nudge();
  await window.advance(10_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(window.timers.size).toBe(0);

  finish();
  await Promise.resolve();
  await window.advance(0);
  expect(refresh).toHaveBeenCalledTimes(2);
  await window.advance(999);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("间隔为 null 时停表，浏览器事件不会恢复，显式 nudge 可恢复", async () => {
  let interval: number | null = null;
  const { poller, window, document, refresh } = fixture(undefined, () => interval);
  poller.nudge();
  await window.advance(0);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(window.timers.size).toBe(0);

  interval = 3_000;
  window.online();
  document.setVisibility("hidden");
  document.setVisibility("visible");
  await window.advance(10_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  poller.nudge();
  await window.advance(0);
  expect(refresh).toHaveBeenCalledTimes(2);
  await window.advance(3_000);
  expect(refresh).toHaveBeenCalledTimes(3);

  interval = null;
  await window.advance(3_000);
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(window.timers.size).toBe(0);
});

test("失败按动态间隔指数退避至 60 秒，成功后恢复基础间隔", async () => {
  let interval = 10_000;
  let fail = false;
  const refresh = mock(async () => { if (fail) throw new Error("网络暂不可用"); });
  const { poller, window } = fixture(refresh, () => interval);
  poller.nudge();
  await window.advance(0);
  fail = true;
  const delays = [10_000, 20_000, 40_000, 60_000, 60_000];
  for (const [index, delay] of delays.entries()) {
    if (index === delays.length - 1) {
      fail = false;
      interval = 6_000;
    }
    await window.advance(delay - 1);
    expect(refresh).toHaveBeenCalledTimes(index + 1);
    await window.advance(1);
    expect(refresh).toHaveBeenCalledTimes(index + 2);
  }
  await window.advance(5_999);
  expect(refresh).toHaveBeenCalledTimes(6);
  await window.advance(1);
  expect(refresh).toHaveBeenCalledTimes(7);
});

test.each([401, 403, 404])("HTTP %i 立即停表并忽略上线与可见事件", async (status) => {
  const refresh = mock(async () => { throw Object.assign(new Error("HTTP 错误"), { status }); });
  const { poller, window, document } = fixture(refresh);
  poller.nudge();
  await window.advance(0);
  window.online();
  document.setVisibility("hidden");
  document.setVisibility("visible");
  await window.advance(120_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(window.timers.size).toBe(0);
});

test("调用方可识别其他终态错误", async () => {
  const terminal = new Error("已移出");
  const document = new FakeDocument();
  const window = new FakeWindow();
  const refresh = mock(async () => { throw terminal; });
  const poller = createAdaptivePoller({
    refresh, getIntervalMs: () => 1_000, isTerminalError: (cause) => cause === terminal,
  }, { document, window });
  poller.nudge();
  await window.advance(60_000);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("restart 按当前间隔重启，忽略已停止范围内的请求结果", async () => {
  let reject!: (error: unknown) => void;
  const request = new Promise<void>((_, fail) => { reject = fail; });
  const refresh = mock(async () => {}).mockImplementationOnce(() => request);
  const { poller, window } = fixture(refresh);
  poller.nudge();
  await window.advance(0);
  poller.restart();
  reject({ status: 404 });
  await Promise.resolve();
  await window.advance(999);
  expect(refresh).toHaveBeenCalledTimes(1);
  await window.advance(1);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("销毁清除定时器与事件监听，后续刷新不再启动", async () => {
  const { poller, window, document, refresh } = fixture();
  const removeVisibility = spyOn(document, "removeEventListener");
  const removeOnline = spyOn(window, "removeEventListener");
  poller.nudge();
  await window.advance(0);
  expect(window.timers.size).toBe(1);
  poller.destroy();
  expect(window.timers.size).toBe(0);
  expect(removeVisibility).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
  expect(removeOnline).toHaveBeenCalledWith("online", expect.any(Function));
  window.online();
  document.setVisibility("visible");
  poller.nudge();
  poller.restart();
  await window.advance(120_000);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("隐藏时的显式刷新等到前台，销毁时丢弃在途刷新后的待办", async () => {
  let finish!: () => void;
  const request = new Promise<void>((resolve) => { finish = resolve; });
  const refresh = mock(() => request);
  const { poller, window, document } = fixture(refresh);
  document.setVisibility("hidden");
  poller.nudge();
  await window.advance(30_000);
  expect(refresh).not.toHaveBeenCalled();
  document.setVisibility("visible");
  await window.advance(0);
  expect(refresh).toHaveBeenCalledTimes(1);

  poller.nudge();
  poller.destroy();
  finish();
  await Promise.resolve();
  await window.advance(30_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(window.timers.size).toBe(0);
});

test("长订阅离线即中止，恢复时只补订一次，销毁后不再恢复", async () => {
  const document = new FakeDocument();
  const window = new FakeWindow();
  const signals: AbortSignal[] = [];
  const poller = createAdaptivePoller({
    pauseOffline: true,
    getIntervalMs: () => 1_000,
    refresh: (signal) => new Promise<void>((resolve) => {
      signals.push(signal);
      signal.addEventListener("abort", () => resolve(), { once: true });
    }),
  }, { document, window });
  poller.restart();
  await window.advance(1_000);
  window.dispatchEvent(new Event("offline"));
  expect(signals[0]?.aborted).toBe(true);
  await Promise.resolve();
  await window.advance(30_000);
  expect(signals).toHaveLength(1);
  window.online();
  await window.advance(0);
  expect(signals).toHaveLength(2);
  window.dispatchEvent(new Event("offline"));
  window.online();
  await Promise.resolve();
  await window.advance(0);
  expect(signals).toHaveLength(3);
  poller.destroy();
  window.online();
  await window.advance(30_000);
  expect(signals).toHaveLength(3);
});
