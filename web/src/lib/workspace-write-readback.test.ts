import { expect, mock, test } from "bun:test";
import type { SurrealConn } from "./surreal";
import { readAfterInterruptedWrite } from "./workspace-write-readback";

function fixture() {
  const bus = new EventTarget();
  let status: SurrealConn["status"] = "reconnecting";
  return {
    get status() { return status; },
    subscribe(event: string, listener: () => void) {
      bus.addEventListener(event, listener);
      return () => bus.removeEventListener(event, listener);
    },
    change(next: SurrealConn["status"]) { status = next; bus.dispatchEvent(new Event(next)); },
  };
}

test("断开的那次写入只在同一逻辑连接重验身份后按原键查询一次", async () => {
  const conn = fixture();
  const original = mock(async () => ({ written: true }));
  const recovery = readAfterInterruptedWrite(conn, original, new AbortController().signal);
  await Promise.resolve();
  expect(original).not.toHaveBeenCalled();
  conn.change("connected");
  expect(await recovery).toEqual({ value: { written: true } });
  conn.change("reconnecting");
  conn.change("connected");
  expect(original).toHaveBeenCalledTimes(1);
});

test("切库、终态断开或等待超时后，不执行迟到的核对", async () => {
  const conn = fixture();
  const ctrl = new AbortController();
  const read = mock(async () => true);
  const abandoned = readAfterInterruptedWrite(conn, read, ctrl.signal);
  ctrl.abort();
  conn.change("connected");
  expect(await abandoned).toBeNull();
  conn.change("reconnecting");
  expect(await readAfterInterruptedWrite(conn, read, new AbortController().signal, 5)).toBeNull();
  conn.change("connected");
  expect(read).not.toHaveBeenCalled();
});
