import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import type { LiveMessage, LiveTableOptions, SurrealConn } from "./surreal";
import { monitorWorkbookLifecycle, type WorkbookLifecycle } from "./workbook-lifecycle";

const workbookId = "workbook:fixture";
const record = new RecordId("workbook", "fixture");
const row = (lifecycle: string) => [{ id: record, lifecycle }];
const event = (lifecycle: string, id = record): LiveMessage => ({ action: "UPDATE", value: { id, lifecycle } });
async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); }

function fixture(routeId = workbookId, actual = record, timeoutMs?: number, retryDelays?: readonly number[]) {
  const observed: WorkbookLifecycle[] = [];
  const requests: Array<{ sql: string; id: string }> = [];
  const registration: { receive?: (message: LiveMessage) => void; options?: LiveTableOptions } = {};
  let read = async (_signal?: AbortSignal): Promise<unknown[]> => [{ id: actual, lifecycle: "active" }];
  let registrations = 0;
  let stopped = 0;
  const callbacks = new Map<string, () => void>();
  const conn: Pick<SurrealConn, "query" | "liveTable" | "subscribe"> = {
    query: (async (sql: string, bindings?: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
      requests.push({ sql, id: String(bindings?.wb) });
      return read(options?.signal);
    }) as SurrealConn["query"],
    liveTable: (async (table: string, receive: (message: LiveMessage) => void, options?: LiveTableOptions) => {
      expect(table).toBe("workbook");
      registrations++;
      registration.receive = receive;
      registration.options = options;
      return () => { stopped++; };
    }) as SurrealConn["liveTable"],
    subscribe(name, listener) { callbacks.set(name, listener); return () => { callbacks.delete(name); }; },
  };
  const monitor = monitorWorkbookLifecycle(conn, routeId, value => observed.push(value), timeoutMs, retryDelays);
  return { monitor, observed, requests, registration, callbacks, get registrations() { return registrations; }, get stopped() { return stopped; }, setRead(fn: typeof read) { read = fn; } };
}

test("lifecycle subscribes to the opened workbook once, archives immediately and reads back restoration", async () => {
  const f = fixture();
  await settle();
  expect(f.observed.at(-1)).toBe("active");
  expect(f.registration.options?.workbookLifecycleId).toBe(workbookId);
  expect(f.requests).toEqual([{ sql: "SELECT id, lifecycle FROM $wb LIMIT 1", id: workbookId }]);
  f.registration.receive?.(event("trash", new RecordId("workbook", "other")));
  expect(f.observed.at(-1)).toBe("active");
  f.registration.receive?.(event("trash"));
  expect(f.observed.at(-1)).toBe("trash");
  expect(f.requests).toHaveLength(1);
  const restore = Promise.withResolvers<unknown[]>();
  f.setRead(() => restore.promise);
  f.registration.receive?.(event("active"));
  expect(f.observed.at(-1)).toBe("trash");
  restore.resolve(row("active"));
  await settle();
  expect(f.observed.at(-1)).toBe("active");
  expect(f.registrations).toBe(1);
  f.monitor.stop();
  expect(f.stopped).toBe(1);
});

test("paused or lost lifecycle checks cannot reopen an archived workbook on a late response", async () => {
  const f = fixture();
  await settle();
  expect(f.observed.at(-1)).toBe("active");
  const stale = Promise.withResolvers<unknown[]>();
  f.setRead(() => stale.promise);
  f.callbacks.get("reconnecting")?.();
  expect(f.observed.at(-1)).toBe("checking");
  f.registration.options?.onSubscribed?.(true);
  f.registration.receive?.(event("trash"));
  expect(f.observed.at(-1)).toBe("trash");
  stale.resolve(row("active"));
  await settle();
  expect(f.observed.at(-1)).toBe("trash");
  f.callbacks.get("disconnected")?.();
  f.setRead(async () => row("trash"));
  f.registration.options?.onSubscribed?.(true);
  await settle();
  expect(f.observed.at(-1)).toBe("trash");
  f.monitor.stop();
  const count = f.observed.length;
  f.registration.receive?.(event("active"));
  await settle();
  expect(f.observed).toHaveLength(count);
});

test("unknown and missing workbook state do not enable editing", async () => {
  const f = fixture();
  f.setRead(async () => [{ id: new RecordId("workbook", "other"), lifecycle: "active" }]);
  await settle();
  expect(f.observed.at(-1)).toBe("unverified");
  f.setRead(async () => []);
  f.monitor.retry();
  await settle();
  expect(f.observed.at(-1)).toBe("missing");
  f.setRead(async () => [{ id: record }]);
  f.monitor.retry();
  await settle();
  expect(f.observed.at(-1)).toBe("active");
  f.registration.receive?.({ action: "DELETE", value: { id: record } });
  expect(f.observed.at(-1)).toBe("missing");
  f.monitor.stop();
});

test.each([
  ["digit-leading generated key", "workbook:1234abcd5678ef90", new RecordId("workbook", "1234abcd5678ef90")],
  ["letter-leading key", "workbook:ab34abcd5678ef90", new RecordId("workbook", "ab34abcd5678ef90")],
  ["numeric key", "workbook:12345", new RecordId("workbook", 12345)],
  ["numeric text key", "workbook:⟨12345⟩", new RecordId("workbook", "12345")],
  ["special-character key", "workbook:⟨case A-1⟩", new RecordId("workbook", "case A-1")],
] as const)("%s opens and observes the exact workbook identity", async (_label, route, actual) => {
  const f = fixture(route, actual);
  try {
    await settle();
    expect(f.observed.at(-1)).toBe("active");
    f.registration.receive?.(event("trash", actual));
    expect(f.observed.at(-1)).toBe("trash");
    f.setRead(async () => [{ id: actual, lifecycle: "active" }]);
    f.registration.receive?.(event("active", actual));
    await settle();
    expect(f.observed.at(-1)).toBe("active");
  } finally { f.monitor.stop(); }
});

test("numeric and numeric-text IDs are distinct, even when their underlying text is alike", async () => {
  const f = fixture("workbook:12345", new RecordId("workbook", 12345));
  try {
    await settle();
    expect(f.observed.at(-1)).toBe("active");
    f.registration.receive?.(event("trash", new RecordId("workbook", "12345")));
    expect(f.observed.at(-1)).toBe("active");
    f.setRead(async () => [{ id: new RecordId("workbook", "12345"), lifecycle: "active" }]);
    f.monitor.retry();
    await settle();
    expect(f.observed.at(-1)).toBe("unverified");
  } finally { f.monitor.stop(); }
});

test("ordinary transient read failure automatically rechecks without a second editing or write operation", async () => {
  const f = fixture(workbookId, record, 20);
  let attempts = 0;
  f.setRead(async () => {
    attempts++;
    if (attempts === 1) throw new Error("fixture temporary interruption");
    return row("active");
  });
  try {
    await settle();
    expect(f.observed.at(-1)).toBe("unverified");
    const until = performance.now() + 1_500;
    while (f.observed.at(-1) !== "active" && performance.now() < until) await Bun.sleep(10);
    expect(f.observed.at(-1)).toBe("active");
    expect(attempts).toBe(2);
    expect(f.registrations).toBe(1);
  } finally { f.monitor.stop(); }
});

test("a timed-out read is canceled, and its late result cannot revive the view", async () => {
  const f = fixture(workbookId, record, 20, [5, 10]);
  const late = Promise.withResolvers<unknown[]>();
  const signals: Array<AbortSignal | undefined> = [];
  let attempts = 0;
  f.setRead(async signal => {
    signals.push(signal);
    attempts++;
    if (attempts === 1) return late.promise;
    return row("trash");
  });
  try {
    const until = performance.now() + 1_500;
    while (f.observed.at(-1) !== "trash" && performance.now() < until) await Bun.sleep(5);
    expect(f.observed).toContain("unverified");
    expect(f.observed.at(-1)).toBe("trash");
    expect(attempts).toBe(2);
    expect(signals[0]?.aborted).toBe(true);
    late.resolve(row("active"));
    await settle();
    expect(f.observed.at(-1)).toBe("trash");
    expect(f.registrations).toBe(1);
  } finally { f.monitor.stop(); }
});

test("persistent failures use only a bounded retry budget until a normal explicit retry", async () => {
  const f = fixture(workbookId, record, 20, [5, 10]);
  let attempts = 0;
  f.setRead(async () => { attempts++; throw new Error("fixture unavailable"); });
  try {
    await Bun.sleep(100);
    expect(attempts).toBe(3);
    expect(f.observed.at(-1)).toBe("unverified");
    expect(f.registrations).toBe(1);
    f.setRead(async () => row("active"));
    f.monitor.retry();
    await settle();
    expect(f.observed.at(-1)).toBe("active");
  } finally { f.monitor.stop(); }
});

test("reconnection restarts confirmation only on the existing registration", async () => {
  const f = fixture(workbookId, record, 20, [5, 10]);
  try {
    await settle();
    expect(f.observed.at(-1)).toBe("active");
    f.callbacks.get("reconnecting")?.();
    await Bun.sleep(50);
    expect(f.observed.at(-1)).toBe("unverified");
    expect(f.requests).toHaveLength(1);
    f.callbacks.get("connected")?.();
    f.registration.options?.onSubscribed?.(true);
    await settle();
    expect(f.observed.at(-1)).toBe("active");
    expect(f.requests).toHaveLength(2);
    expect(f.registrations).toBe(1);
  } finally { f.monitor.stop(); }
});
