import { expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import type { LiveMessage, LiveTableOptions, SurrealConn } from "./surreal";
import { monitorWorkbookLifecycle, type WorkbookLifecycle } from "./workbook-lifecycle";

const workbookId = "workbook:fixture";
const record = new RecordId("workbook", "fixture");
const row = (lifecycle: string) => [{ id: record, lifecycle }];
const event = (lifecycle: string, id = record): LiveMessage => ({ action: "UPDATE", value: { id, lifecycle } });
async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); }

function fixture() {
  const observed: WorkbookLifecycle[] = [];
  const requests: Array<{ sql: string; id: string }> = [];
  const registration: { receive?: (message: LiveMessage) => void; options?: LiveTableOptions } = {};
  let read = async (): Promise<unknown[]> => row("active");
  let registrations = 0;
  let stopped = 0;
  const callbacks = new Map<string, () => void>();
  const conn: Pick<SurrealConn, "query" | "liveTable" | "subscribe"> = {
    query: (async (sql: string, bindings?: Record<string, unknown>) => {
      requests.push({ sql, id: String(bindings?.wb) });
      return read();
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
  const monitor = monitorWorkbookLifecycle(conn, workbookId, value => observed.push(value));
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
