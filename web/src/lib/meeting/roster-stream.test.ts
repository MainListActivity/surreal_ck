import { expect, mock, test } from "bun:test";
import { createAdaptivePoller } from "./adaptive-poller";
import { RosterRequestError } from "./roster";
import { connectRosterStream, rosterCookieOnStream, rosterStreamUrl } from "./roster-stream";

class Clock extends EventTarget {
  now = 0;
  private id = 0;
  private readonly jobs = new Map<number, { at: number; callback: () => void }>();

  setTimeout(callback: () => void, delay: number) {
    this.jobs.set(++this.id, { at: this.now + delay, callback });
    return this.id;
  }
  clearTimeout(id?: number) { if (id !== undefined) this.jobs.delete(id); }

  async advance(ms: number) {
    await Promise.resolve();
    const end = this.now + ms;
    for (;;) {
      const next = [...this.jobs].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > end) break;
      const [id, { at, callback }] = next;
      this.now = at;
      this.jobs.delete(id);
      callback();
      await Promise.resolve();
    }
    this.now = end;
  }
}

class Socket {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  send = mock<(_: string) => void>();

  open() { this.readyState = 1; this.onopen?.(new Event("open")); }
  frame(data: object) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })); }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close", { code }));
  }
}

const url = new URL("wss://app.example/api/meeting/roster/stream?meeting=roster_meeting%3Aa");
type Frame = { type: "snapshot"; state: "open" | "closed" };
function fixture(extra: Partial<Parameters<typeof connectRosterStream<Frame>>[0]> = {}, timer = new Clock()) {
  const sockets: Socket[] = [];
  const onSnapshot = mock(({ state }: Frame) => state === "closed");
  const onOnline = mock();
  const onFallback = mock();
  const onDenied = mock();
  const stream = connectRosterStream({
    url: () => url, onSnapshot, onOnline, onFallback, onDenied, ...extra,
  }, { timer, open: (target) => {
    expect(target).toEqual(url);
    const socket = new Socket();
    sockets.push(socket);
    return socket;
  } });
  return { stream, timer, sockets, onSnapshot, onOnline, onFallback, onDenied };
}

test("同源保留 Cookie，跨源使用独立会议源并拒绝 HTTPS 页面的明文连接", () => {
  const path = "/api/meeting/roster/stream";
  const base = "https://l.maplayer.top";
  const meetingId = "roster_meeting:⟨1fixture⟩";
  const slot = "0123456789ab";
  const local = rosterStreamUrl(path, { origin: "", pageOrigin: base, meetingId, slot });
  expect(local.origin).toBe("wss://l.maplayer.top");
  expect(local.pathname).toBe(path);
  expect([...local.searchParams]).toEqual([["meeting", meetingId], ["slot", slot]]);
  expect(rosterCookieOnStream(local, base)).toBe(true);
  const external = rosterStreamUrl(path, { origin: "https://data.maplayer.top", pageOrigin: base });
  expect(external.href).toBe("wss://data.maplayer.top" + path);
  expect(rosterCookieOnStream(external, base)).toBe(false);
  expect(rosterStreamUrl(path, { origin: "ws://localhost:5173", pageOrigin: "http://localhost:5173" }).href).toBe("ws://localhost:5173" + path);
  expect(() => rosterStreamUrl(path, { origin: "ws://elsewhere.test", pageOrigin: base })).toThrow();
  expect(() => rosterStreamUrl(path, { origin: "https://data.maplayer.top/rpc", pageOrigin: base })).toThrow();
});

test("在线两分钟没有轮询，断线时降级，重新打开即终止在途轮询", async () => {
  const timer = new Clock();
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" as const });
  let pollingSignal: AbortSignal | undefined;
  const refresh = mock((signal: AbortSignal) => {
    pollingSignal = signal;
    return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const poller = createAdaptivePoller({ refresh, getIntervalMs: () => 4000 }, { window: timer, document: page });
  const { stream, sockets } = fixture({ onOnline: poller.stop, onFallback: poller.restart }, timer);
  await timer.advance(0);
  sockets[0]!.open();
  sockets[0]!.frame({ type: "snapshot", state: "open" });
  for (let i = 0; i < 5; i++) {
    await timer.advance(25_000);
    sockets[0]!.frame({ type: "ping" });
    timer.dispatchEvent(new Event("online"));
  }
  expect(refresh).not.toHaveBeenCalled();
  sockets[0]!.close(1006);
  await timer.advance(4000);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(sockets).toHaveLength(2);
  sockets[1]!.open();
  expect(stream.online).toBe(true);
  sockets[1]!.frame({ type: "snapshot", state: "open" });
  for (let i = 0; i < 3; i++) {
    await timer.advance(25_000);
    sockets[1]!.frame({ type: "ping" });
  }
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(pollingSignal?.aborted).toBe(true);
  stream.stop();
  poller.destroy();
});

test("连接失败按 1、2、5、10、30 秒退避，稳定后的异常断开从 1 秒重试", async () => {
  const { sockets, timer, stream, onFallback, onSnapshot } = fixture();
  await timer.advance(0);
  for (const [index, delay] of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000].entries()) {
    sockets[index]!.close(1006);
    await timer.advance(delay - 1);
    expect(sockets).toHaveLength(index + 1);
    await timer.advance(1);
    expect(sockets).toHaveLength(index + 2);
  }
  expect(onFallback).toHaveBeenCalledTimes(1);
  sockets[6]!.open();
  const snapshot = { type: "snapshot", state: "open" };
  sockets[6]!.frame(snapshot);
  expect(onSnapshot).toHaveBeenCalledWith(snapshot);
  sockets[6]!.close(1006);
  await timer.advance(1000);
  expect(sockets).toHaveLength(8);
  stream.stop();
});

test("握手超时及心跳失联都会降级，结束快照销毁连接和退避计时器", async () => {
  const { sockets, stream, timer, onFallback } = fixture();
  await timer.advance(8_000);
  expect(onFallback).toHaveBeenCalledTimes(1);
  await timer.advance(1000);
  sockets[1]!.open();
  sockets[1]!.frame({ type: "snapshot", state: "open" });
  await timer.advance(60_000);
  expect(onFallback).toHaveBeenCalledTimes(2);
  await timer.advance(1000);
  sockets[2]!.open();
  sockets[2]!.frame({ type: "snapshot", state: "closed" });
  expect(stream.online).toBe(false);
  await timer.advance(120_000);
  expect(sockets).toHaveLength(3);
});

test.each([401, 403])("签发返回 HTTP %i 时彻底停用连接和兜底", async (status) => {
  const issue = mock(async () => { throw new RosterRequestError(status, "授权失效"); });
  const { timer, sockets, onDenied, onFallback } = fixture({ url: issue });
  await timer.advance(120_000);
  expect(onDenied).toHaveBeenCalledTimes(1);
  expect(onFallback).not.toHaveBeenCalled();
  expect(issue).toHaveBeenCalledTimes(1);
  expect(sockets).toHaveLength(0);
});

test("鉴权关闭码停止连接，组件销毁取消在途的流票据签发", async () => {
  const { timer, sockets, onDenied, onFallback } = fixture();
  await timer.advance(0);
  sockets[0]!.open();
  sockets[0]!.close(4403);
  await timer.advance(120_000);
  expect(onDenied).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
  expect(onFallback).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(1);

  let signal: AbortSignal | undefined;
  let issue!: (url: URL) => void;
  const pending = fixture({ url: (request) => {
    signal = request;
    return new Promise((resolve) => { issue = resolve; });
  } });
  pending.stream.stop();
  expect(signal?.aborted).toBe(true);
  issue(url);
  await pending.timer.advance(120_000);
  expect(pending.sockets).toHaveLength(0);
});

test("刷新与媒体续签在同一个 WebSocket 上发送", async () => {
  const { timer, sockets, stream } = fixture();
  await timer.advance(0);
  const socket = sockets[0]!;
  socket.open();
  socket.frame({ type: "snapshot", state: "open" });
  stream.refresh();
  expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "refresh" }));
  const grant = { role: "listener", leaseExpiresAt: 100_000, token: "fixture", url: "wss://media.example" };
  const renewal = stream.renewMedia(true);
  expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "renew-media", id: 1, consent: true }));
  socket.frame({ type: "media", id: 1, credentials: grant });
  expect(await renewal).toEqual(grant);
  stream.stop();
});
