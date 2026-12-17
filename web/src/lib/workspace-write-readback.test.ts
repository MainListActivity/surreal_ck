import { expect, mock, test } from "bun:test";
import type { SurrealConn } from "./surreal";
import { createWriteReadbackBatch, MAX_READBACK_ROWS, readAfterInterruptedWrite } from "./workspace-write-readback";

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

test("正常重连不会发核对读；并发未确认只触发一批，超出上限不补发", async () => {
  const conn = fixture();
  const read = mock(async (ids: readonly string[]) => new Map(ids.map(id => [id, "persisted"])));
  const stagger = mock(async () => {});
  const check = createWriteReadbackBatch(conn, new AbortController().signal, read, stagger);
  conn.change("connected");
  expect(read).not.toHaveBeenCalled();
  conn.change("reconnecting");
  const group = Array.from({ length: MAX_READBACK_ROWS + 3 }, (_, i) => check(`fixture:r${i}`));
  const same = check("fixture:r1");
  expect(same).toBe(group[1]);
  expect(read).not.toHaveBeenCalled();
  conn.change("connected");
  const results = await Promise.all(group);
  expect(read).toHaveBeenCalledTimes(1);
  expect(stagger).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[0]).toHaveLength(MAX_READBACK_ROWS);
  expect(results.slice(0, MAX_READBACK_ROWS).every(result => result?.value === "persisted")).toBe(true);
  expect(results.slice(MAX_READBACK_ROWS)).toEqual([null, null, null]);
});

test("错峰期间切工作区，不能在新连接上执行旧核对", async () => {
  const conn = fixture();
  const ctrl = new AbortController();
  const delay = Promise.withResolvers<void>();
  const read = mock(async () => new Map<string, unknown>());
  const check = createWriteReadbackBatch(conn, ctrl.signal, read, () => delay.promise);
  const pending = check("fixture:old");
  conn.change("connected");
  await Promise.resolve();
  ctrl.abort();
  delay.resolve();
  expect(await pending).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

test("核对等待上限到时，错峰回调不能再迟到发出查询", async () => {
  const conn = fixture();
  conn.change("connected");
  const delayed = Promise.withResolvers<void>();
  const read = mock(async () => true);
  const result = await readAfterInterruptedWrite(conn, async (valid) => {
    await delayed.promise;
    return valid() ? read() : null;
  }, new AbortController().signal, 5);
  expect(result).toBeNull();
  delayed.resolve();
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
});
