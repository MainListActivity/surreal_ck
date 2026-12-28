import { expect, test } from "bun:test";
import { isWorkspaceConnectionWriteLocked, type LiveTableOptions, type SurrealConn } from "./surreal";
import { monitorWorkspaceWriteState, type WorkspaceWriteStatus } from "./workspace-write-state";

function pendingLiveFixture(confirmationTimeoutMs?: number) {
  const statuses: WorkspaceWriteStatus[] = [];
  let live: LiveTableOptions | undefined;
  const conn = {
    async query() { return [{ key: "current", hosted: false }]; },
    async liveTable(_table: string, _receive: unknown, options: LiveTableOptions) {
      live = options;
      return () => {};
    },
    subscribe() { return () => {}; },
  } as unknown as SurrealConn;
  const monitor = monitorWorkspaceWriteState(conn, (status) => statuses.push(status), { confirmationTimeoutMs });
  return { conn, monitor, statuses, confirmLive: () => live?.onSubscribed?.(false) };
}

test("初次读取成功但 LIVE 尚未确认时，继续显示检查中并保持只读", async () => {
  const { conn, monitor, statuses, confirmLive } = pendingLiveFixture();
  try {
    await monitor.ready;
    expect(statuses).toEqual(["checking"]);
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();

    confirmLive();
    await Promise.resolve();
    expect(statuses).toEqual(["checking", "writable"]);
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeFalse();
  } finally {
    monitor.stop();
  }
});

test("确认超时才显示无法确认，重试时保持只读直到确认完成", async () => {
  const { conn, monitor, statuses, confirmLive } = pendingLiveFixture(0);
  try {
    await monitor.ready;
    expect(statuses).toEqual(["checking"]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(statuses).toEqual(["checking", "unverified"]);
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();

    monitor.retry();
    await Promise.resolve();
    expect(statuses).toEqual(["checking", "unverified", "checking"]);
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();
    confirmLive();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(statuses).toEqual(["checking", "unverified", "checking", "writable"]);
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeFalse();
  } finally {
    monitor.stop();
  }
});

test("初次读取未返回时，超时让工作区仍能以只读状态打开", async () => {
  const statuses: WorkspaceWriteStatus[] = [];
  const conn = {
    query: () => new Promise(() => {}),
    async liveTable() { return () => {}; },
    subscribe() { return () => {}; },
  } as unknown as SurrealConn;
  const monitor = monitorWorkspaceWriteState(conn, (status) => statuses.push(status), { confirmationTimeoutMs: 0 });
  try {
    await monitor.ready;
    expect(statuses).toEqual(["checking", "unverified"]);
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();
  } finally {
    monitor.stop();
  }
});

test("状态未知或 LIVE/读取失败时保持只读；重试成功才解锁", async () => {
  let row: unknown;
  let fail = true;
  let live: LiveTableOptions | undefined;
  let status: WorkspaceWriteStatus | undefined;
  const conn = {
    async query() { if (fail) throw new Error("offline"); return row ? [row] : []; },
    async liveTable(_table: string, _receive: unknown, options: LiveTableOptions) { live = options; return () => {}; },
    subscribe() { return () => {}; },
  } as unknown as SurrealConn;
  const monitor = monitorWorkspaceWriteState(conn, (next) => { status = next; });
  expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();
  try {
    await monitor.ready;
    expect(status).toBe("unverified");
    live?.onSubscribed?.(false);
    fail = false;
    monitor.retry();
    await Promise.resolve();
    expect(status).toBe("unverified");
    row = { key: "current", hosted: false };
    monitor.retry();
    await Promise.resolve();
    expect(status).toBe("writable");
    live?.onPaused?.();
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();
    row = { key: "current", hosted: true, writable_until: new Date(Date.now() - 1000) };
    monitor.retry();
    live?.onSubscribed?.(false);
    await Promise.resolve();
    expect(status).toBe("lapsed");
    fail = true;
    monitor.retry();
    await Promise.resolve();
    expect(status).toBe("unverified");
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();
  } finally {
    monitor.stop();
  }
});

test("升级暂停时显示维护并只读；解除后按原来的到期状态恢复", async () => {
  let rows: unknown[] = [{ key: "current", hosted: false }, { key: "upgrade", hosted: true }];
  let live: LiveTableOptions | undefined;
  let changed: (() => void) | undefined;
  const statuses: WorkspaceWriteStatus[] = [];
  const conn = {
    async query() { return rows; },
    async liveTable(_table: string, receive: () => void, options: LiveTableOptions) { live = options; changed = receive; return () => {}; },
    subscribe() { return () => {}; },
  } as unknown as SurrealConn;
  const monitor = monitorWorkspaceWriteState(conn, (status) => statuses.push(status));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    live?.onSubscribed?.(false);
    await settle();
    expect(statuses.at(-1)).toBe("upgrading");
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();
    rows = [{ key: "current", hosted: true, writable_until: new Date(Date.now() - 1000) }];
    changed?.();
    await settle();
    expect(statuses.at(-1)).toBe("lapsed");
    rows = [{ key: "current", hosted: false }];
    changed?.();
    await settle();
    expect(statuses.at(-1)).toBe("writable");
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeFalse();
  } finally {
    monitor.stop();
  }
});
