import { expect, test } from "bun:test";
import { isWorkspaceConnectionWriteLocked, type LiveTableOptions, type SurrealConn } from "./surreal";
import { monitorWorkspaceWriteState, type WorkspaceWriteStatus } from "./workspace-write-state";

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
    row = { hosted: false };
    monitor.retry();
    await Promise.resolve();
    expect(status).toBe("writable");
    live?.onPaused?.();
    expect(isWorkspaceConnectionWriteLocked(conn)).toBeTrue();
    row = { hosted: true, writable_until: new Date(Date.now() - 1000) };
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
