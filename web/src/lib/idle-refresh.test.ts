import { expect, mock, test } from "bun:test";
import { startIdleRefresh, waitUntilVisible } from "./idle-refresh";

class Page extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  show(visible: boolean) {
    this.visibilityState = visible ? "visible" : "hidden";
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

class Clock {
  now = 0;
  id = 0;
  timers = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, delay: number) {
    this.timers.set(++this.id, { at: this.now + delay, fn });
    return this.id;
  }
  clearTimeout(id: number) { this.timers.delete(id); }
  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      this.now = next[1].at;
      this.timers.delete(next[0]);
      next[1].fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.now = end;
  }
}

const hour = 3600_000;
test("空闲一小时三路配额读取不超过预算，隐藏时停止且恢复只补一轮", async () => {
  const document = new Page();
  const window = new Clock();
  const fetch = mock(async (_url: string) => {});
  const stop = startIdleRefresh("quota", async () => {
    for (const path of ["quota", "transcription-usage", "pro-trial"]) void fetch("/api/workspaces/test/" + path);
    return "ok";
  }, { document, window });
  await window.advance(hour);
  expect(fetch.mock.calls.length).toBe(39); // includes initial reads
  expect(fetch.mock.calls.length).toBeLessThanOrEqual(60);
  document.show(false);
  fetch.mockClear();
  await window.advance(hour);
  expect(fetch).not.toHaveBeenCalled();
  document.show(true);
  document.show(true);
  await window.advance(1);
  expect(fetch).toHaveBeenCalledTimes(3);
  stop();
  document.show(false);
  document.show(true);
  await window.advance(hour);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("配额失败指数退避至半小时，成功恢复五分钟间隔", async () => {
  const document = new Page();
  const window = new Clock();
  const calls: number[] = [];
  const stop = startIdleRefresh("quota", async () => {
    calls.push(window.now / 60_000);
    if (calls.length === 1) throw new Error("offline");
    return calls.length < 5 ? "backoff" : "ok";
  }, { document, window });
  await window.advance(95 * 60_000);
  expect(calls).toEqual([0, 10, 30, 60, 90, 95]);
  stop();
});

test("隐藏期间不触发会话检查，切回时串行补刷，卸载不复活", async () => {
  const document = new Page();
  const window = new Clock();
  document.show(false);
  let release!: () => void;
  const read = mock(() => new Promise<"ok">(resolve => { release = () => resolve("ok"); }));
  const stop = startIdleRefresh("session", read, { document, window });
  await window.advance(hour);
  expect(read).not.toHaveBeenCalled();
  document.show(true);
  await window.advance(0);
  document.show(false);
  document.show(true);
  await window.advance(hour);
  expect(read).toHaveBeenCalledTimes(1);
  release();
  await Promise.resolve();
  await window.advance(0);
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  release();
  await Promise.resolve();
  expect(window.timers.size).toBe(0);
});

test("隐藏时等到页面可见才读进度，取消时移除等待", async () => {
  const page = new Page();
  page.show(false);
  const controller = new AbortController();
  let called = false;
  const pending = waitUntilVisible(controller.signal, page).then(() => { called = true; });
  await Promise.resolve();
  expect(called).toBe(false);
  page.show(true);
  await pending;
  expect(called).toBe(true);
  page.show(false);
  const cancelled = waitUntilVisible(controller.signal, page);
  controller.abort();
  await expect(cancelled).rejects.toThrow();
});

test("会议大厅持续换票失败也遵守预算，后台不再请求", async () => {
  const document = new Page();
  const window = new Clock();
  const exchange = mock(async () => { throw new Error("offline"); });
  const stop = startIdleRefresh("invitations", exchange, { document, window });
  await window.advance(hour);
  expect(exchange.mock.calls.length).toBeGreaterThan(0);
  expect(exchange.mock.calls.length).toBeLessThanOrEqual(60);
  document.show(false);
  exchange.mockClear();
  await window.advance(hour);
  expect(exchange).not.toHaveBeenCalled();
  stop();
});
