import { expect, mock, test } from "bun:test";
import { createBrowserConn, type LiveTableOptions, type SurrealConn } from "./surreal";
import { monitorMembership } from "./workspace-membership";

const tick = () => Bun.sleep(0);
type Row = { is_admin: boolean; disabled_at?: string };
const admin = { is_admin: true };
const member = { is_admin: false };
function fixture(role: "admin" | "participant" = "admin") {
  let signal!: () => void;
  let disconnect!: () => void;
  let options!: LiveTableOptions;
  const onChange = mock(() => {});
  const read = mock(async (): Promise<Row[]> => [admin]);
  const conn = {
    status: "connected", query: read,
    subscribe: (_: string, f: () => void) => { disconnect = f; return () => {}; },
    liveTable: async (t: string, f: () => void, o: LiveTableOptions) => {
      expect(t).toBe("user");
      signal = f;
      options = o;
      return () => {};
    },
  };
  const watch = monitorMembership(conn as unknown as SurrealConn, "subject-one", role, onChange);
  return { read, onChange, watch, signal, disconnect, options, conn };
}

test("仅监听本人，LIVE 只触发重读，普通成员不会因无 admin 标志被退出", async () => {
  const f = fixture("participant");
  expect(f.options.memberSubject).toBe("subject-one");
  f.read.mockResolvedValue([member]);
  f.options.onSubscribed?.(false);
  await tick();
  f.signal();
  await tick();
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(f.onChange).not.toHaveBeenCalled();
  f.read.mockResolvedValue([{ ...member, disabled_at: "2026-01-01" }]);
  f.signal();
  await tick();
  expect(f.onChange.mock.calls).toEqual([["removed"]]);
  expect(f.options.signal?.aborted).toBe(true);
  f.signal();
  expect(f.read).toHaveBeenCalledTimes(3);
});

test("断线期间变更，重订后复查；暂时查询失败不是成员失权", async () => {
  const f = fixture();
  f.read.mockRejectedValueOnce(new Error("offline"));
  f.options.onSubscribed?.(false);
  await tick();
  expect(f.onChange).not.toHaveBeenCalled();
  f.read.mockResolvedValue([member]);
  f.options.onSubscribed?.(true);
  await tick();
  expect(f.onChange.mock.calls).toEqual([["demoted"]]);
});

test("新事件、暂停和退出时不采信已过期的异步回执", async () => {
  for (const scenario of ["new", "pause", "switch", "disconnect"]) {
    const f = fixture();
    let finish!: (rows: Row[]) => void;
    f.read.mockImplementationOnce(() => new Promise<Row[]>((resolve) => { finish = resolve; }));
    f.signal();
    if (scenario === "new") f.signal();
    if (scenario === "pause") f.options.onPaused?.();
    if (scenario === "switch") f.watch.stop();
    if (scenario === "disconnect") f.disconnect();
    finish([]);
    await tick();
    expect(f.onChange).not.toHaveBeenCalled();
    f.watch.stop();
  }
});

test("成员行删除时不依赖 LIVE 附带的旧角色", async () => {
  const f = fixture();
  f.read.mockResolvedValue([]);
  f.signal();
  await tick();
  expect(f.onChange.mock.calls).toEqual([["removed"]]);
});

test("SDK 成员监听只取 id，缺少主体或非成员表时不退化成全表订阅", async () => {
  const where = mock(() => Promise.resolve({ subscribe: () => () => {} }));
  const fields = mock(() => ({ where }));
  const conn = createBrowserConn({ live: () => ({ fields }) } as never);
  const stop = await conn.liveTable("user", () => {}, { memberSubject: "subject-one" });
  expect(fields.mock.calls).toEqual([["id"]]);
  expect(where).toHaveBeenCalledTimes(1);
  await stop();
  await expect(conn.liveTable("user", () => {}, { memberSubject: "" })).rejects.toThrow("invalid-member-watch");
  await expect(conn.liveTable("other", () => {}, { memberSubject: "a" })).rejects.toThrow("invalid-member-watch");
});
