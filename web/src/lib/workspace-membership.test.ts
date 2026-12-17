import { expect, mock, test } from "bun:test";
import { createBrowserConn, type LiveMessage, type LiveTableOptions, type SurrealConn } from "./surreal";
import { WORKSPACE_MEMBER_RECHECK } from "@surreal-ck/shared/workspace-member-recheck";
import { monitorMembership, type CurrentMembership } from "./workspace-membership";

const tick = () => Bun.sleep(0);
type Row = { is_admin: boolean; disabled_at?: string };
const admin = { is_admin: true };
const member = { is_admin: false };
function fixture(role: "admin" | "participant" = "admin", authority?: (signal: AbortSignal) => Promise<CurrentMembership>) {
  let signal!: (message?: LiveMessage) => void;
  let disconnect!: () => void;
  let options!: LiveTableOptions;
  const onChange = mock(() => {});
  const read = mock(async (): Promise<Row[]> => [admin]);
  const conn = {
    status: "connected", query: read,
    subscribe: (_: string, f: () => void) => { disconnect = f; return () => {}; },
    liveTable: async (t: string, f: (message: LiveMessage) => void, o: LiveTableOptions) => {
      expect(t).toBe(authority ? WORKSPACE_MEMBER_RECHECK : "user");
      signal = (message) => f(message ?? { action: "UPDATE", value: {} });
      options = o;
      return () => {};
    },
  };
  const watch = monitorMembership(conn as unknown as SurrealConn, "subject-one", role, onChange, authority);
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

test("提示不能直接授拒权：规范 ID 合并、未知结果无变化、仍在同一最佳状态才应用", async () => {
  const first = "d9b49cc4-3814-40b4-8b30-534553750eab";
  let reply!: (state: CurrentMembership) => void;
  const authority = mock((_abort: AbortSignal) => new Promise<CurrentMembership>((resolve) => { reply = resolve; }));
  const f = fixture("admin", authority);
  try {
    f.signal({ action: "UPDATE", value: { revision: "not-a-uuid", state: "removed" } });
    expect(authority).not.toHaveBeenCalled();
    const notice: LiveMessage = { action: "UPDATE", value: { revision: first, state: "removed" } };
    f.signal(notice);
    f.signal(notice);
    expect(authority).toHaveBeenCalledTimes(1);
    reply("unknown");
    await tick();
    expect(f.onChange).not.toHaveBeenCalled();
    f.signal(notice);
    f.signal({ action: "CREATE", value: { revision: crypto.randomUUID() } });
    f.signal({ action: "CREATE", value: { revision: crypto.randomUUID() } });
    expect(authority).toHaveBeenCalledTimes(1);
  } finally { f.watch.stop(); }

  const stale = fixture("admin", authority);
  stale.signal({ action: "CREATE", value: { revision: first } });
  stale.watch.stop();
  reply("removed");
  await tick();
  expect(stale.onChange).not.toHaveBeenCalled();
});

test("已确认降级的实际权限回执而非 LIVE 字段使旧页面退出", async () => {
  const f = fixture("admin", async () => "participant");
  f.signal({ action: "CREATE", value: { revision: crypto.randomUUID(), state: "admin" } });
  await tick();
  expect(f.onChange.mock.calls).toEqual([["demoted"]]);
  expect(f.options.signal?.aborted).toBe(true);
});

test("伪造语义和重复提醒最多触发一次本人复查：两类正常角色都不误退出", async () => {
  for (const role of ["admin", "participant"] as const) {
    const authority = mock(async () => role);
    const f = fixture(role, authority);
    try {
      const forged: LiveMessage = { action: "UPDATE", value: { revision: crypto.randomUUID(), state: "removed" } };
      for (let i = 0; i < 24; i++) f.signal(forged);
      await tick();
      expect(authority).toHaveBeenCalledTimes(1);
      expect(f.onChange).not.toHaveBeenCalled();
    } finally { f.watch.stop(); }
  }
});
