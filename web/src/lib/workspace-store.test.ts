import { describe, expect, test } from "bun:test";
import type { SurrealConn, SurrealConnectInput } from "./surreal";
import { createWorkspaceState } from "./workspace-store";
import { currentUserDisplayName } from "./display-name";

function fakeConn() {
  const listeners = new Map<string, (...payload: unknown[]) => void>();
  let status: SurrealConn["status"] = "connected";
  const conn: SurrealConn = {
    get status() {
      return status;
    },
    async connect() {
      status = "connected";
      return true;
    },
    async authenticate() {
      return {};
    },
    async use(what) {
      return what ?? { namespace: null, database: null };
    },
    async close() {
      status = "disconnected";
      return true;
    },
    subscribe(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
  };
  return {
    conn,
    emit(event: string, ...payload: unknown[]) {
      listeners.get(event)?.(...payload);
    },
    setStatus(next: SurrealConn["status"]) {
      status = next;
    },
  };
}

const workspaceInput = {
  rawToken: "raw.jwt",
  dbName: "ws_a1b2c3d4e5f6",
  role: "participant",
  user: {
    subject: "user:ada",
    email: "ada@example.test",
    name: "Ada",
  },
};

function setup() {
  const fake = fakeConn();
  const connectInputs: SurrealConnectInput[] = [];
  const state = createWorkspaceState({
    surrealUrl: "ws://localhost:8000/rpc",
    namespace: "main",
    connect: async (input) => {
      connectInputs.push(input);
      return fake.conn;
    },
  });
  return { state, fake, connectInputs };
}

describe("workspace 状态层", () => {
  test("enterWorkspace 用 scope module 输入 + raw token 连库", async () => {
    const { state, connectInputs } = setup();

    await state.enterWorkspace(workspaceInput);

    expect(connectInputs).toEqual([
      {
        url: "ws://localhost:8000/rpc",
        rawToken: "raw.jwt",
        namespace: "main",
        dbName: "ws_a1b2c3d4e5f6",
      },
    ]);
    expect(state.currentUser).toEqual({
      subject: "user:ada",
      email: "ada@example.test",
      name: "Ada",
    });
    expect(state.currentWorkspace).toMatchObject({
      dbName: "ws_a1b2c3d4e5f6",
      role: "participant",
    });
    expect(state.connectionState).toBe("open");
  });

  test("断线时 connectionState 变 closed，恢复后回 open", async () => {
    const { state, fake } = setup();

    await state.enterWorkspace(workspaceInput);
    expect(state.connectionState).toBe("open");

    fake.emit("disconnected");
    expect(state.connectionState).toBe("closed");

    fake.emit("reconnecting");
    expect(state.connectionState).toBe("closing");

    fake.emit("connected", "ws://localhost:8000/rpc");
    expect(state.connectionState).toBe("open");
  });

  test("JJI-022 进入工作区就载入昵称，保存后订阅方同步显示新名称", async () => {
    const fake = fakeConn();
    const names: string[] = [];
    const state = createWorkspaceState({
      surrealUrl: "ws://localhost:8000/rpc",
      namespace: "main",
      connect: async () => fake.conn,
      loadCurrentUser: async () => ({ displayName: "已保存的名称", email: "ada@example.test" }),
      onChange: ({ currentUser }) => names.push(currentUserDisplayName(currentUser)),
    });

    await state.enterWorkspace(workspaceInput);
    state.setCurrentUserDisplayName("新名称");
    state.setCurrentUserDisplayName(null);

    expect(names).toEqual(["Ada", "已保存的名称", "新名称", "Ada"]);
  });

  test("JJI-022 较旧的昵称读取结果不会覆盖新工作区及刚保存的名称", async () => {
    const fake = fakeConn();
    const first = Promise.withResolvers<{ displayName: string; email: string }>();
    const second = Promise.withResolvers<{ displayName: string; email: string }>();
    const profiles = [first, second];
    const state = createWorkspaceState({
      surrealUrl: "ws://localhost:8000/rpc",
      namespace: "main",
      connect: async () => fake.conn,
      loadCurrentUser: () => profiles.shift()?.promise ?? Promise.resolve(null),
    });

    await state.enterWorkspace(workspaceInput);
    await state.enterWorkspace({ ...workspaceInput, dbName: "ws_other" });
    first.resolve({ displayName: "旧工作区名称", email: "ada@example.test" });
    await first.promise;
    expect(state.currentUser?.displayName).toBeUndefined();

    state.setCurrentUserDisplayName("刚保存的名称");
    second.resolve({ displayName: "更新前名称", email: "ada@example.test" });
    await second.promise;

    expect(state.currentUser?.displayName).toBe("刚保存的名称");
  });

  test("onChange 在进入 workspace 和断线/重连时推送最新快照", async () => {
    const fake = fakeConn();
    const snapshots: string[] = [];
    const state = createWorkspaceState({
      surrealUrl: "ws://localhost:8000/rpc",
      namespace: "main",
      connect: async () => fake.conn,
      onChange: (snap) => snapshots.push(snap.connectionState),
    });

    await state.enterWorkspace(workspaceInput);
    fake.emit("disconnected");
    fake.emit("connected", "ws://localhost:8000/rpc");

    expect(snapshots).toEqual(["open", "closed", "open"]);
  });

  test("setCurrentWorkspaceName 更新当前 workspace 名称并通知 runes 镜像", async () => {
    const fake = fakeConn();
    const names: Array<string | undefined> = [];
    const state = createWorkspaceState({
      surrealUrl: "ws://localhost:8000/rpc",
      namespace: "main",
      connect: async () => fake.conn,
      onChange: (snap) => names.push(snap.currentWorkspace?.name),
    });

    await state.enterWorkspace({ ...workspaceInput, slug: "acme", name: "Acme" });
    state.setCurrentWorkspaceName("Acme Legal");

    expect(state.currentWorkspace).toMatchObject({
      slug: "acme",
      name: "Acme Legal",
    });
    expect(names).toEqual(["Acme", "Acme Legal"]);
  });
});

test("a late connection cannot publish the superseded workspace snapshot", async () => {
  const old = fakeConn();
  const next = fakeConn();
  const delayed = Promise.withResolvers<SurrealConn>();
  const state = createWorkspaceState({
    surrealUrl: "ws://localhost:8000/rpc",
    namespace: "main",
    connect: input => input.dbName === workspaceInput.dbName ? delayed.promise : Promise.resolve(next.conn),
  });
  let current = true;
  const first = state.enterWorkspace({ ...workspaceInput, current: () => current });
  current = false;
  await state.enterWorkspace({ ...workspaceInput, dbName: "ws_next" });
  delayed.resolve(old.conn);
  await expect(first).rejects.toThrow("Workspace entry superseded");
  expect(state.currentWorkspace?.dbName).toBe("ws_next");
  expect(state.connectionState).toBe("open");
  expect(old.conn.status).toBe("disconnected");
  expect(next.conn.status).toBe("connected");
});


test("retiring a workspace clears its identity and ignores a late profile update", async () => {
  const fake = fakeConn();
  const profile = Promise.withResolvers<{ displayName: string; email: string }>();
  const state = createWorkspaceState({ surrealUrl: "ws://localhost:8000/rpc", namespace: "main", connect: async () => fake.conn, loadCurrentUser: () => profile.promise });
  await state.enterWorkspace(workspaceInput);
  state.endSession();
  profile.resolve({ displayName: "Late fixture", email: "fixture@example.test" });
  await profile.promise;
  fake.emit("connected");
  expect(state.currentWorkspace).toBeNull();
  expect(state.currentUser).toBeNull();
  expect(state.connectionState).toBe("closed");
});

test("可先完成进入再读昵称，退出后不再启动已排队的读取", async () => {
  let calls = 0;
  let load: (() => void) | undefined;
  const state = createWorkspaceState({
    surrealUrl: "ws://localhost:8000/rpc", namespace: "main", connect: async () => fakeConn().conn,
    loadCurrentUser: async () => { calls++; return null; },
  });
  await state.enterWorkspace(workspaceInput, run => { load = run; });
  expect(calls).toBe(0);
  load?.();
  expect(calls).toBe(1);
  await state.enterWorkspace(workspaceInput, run => { load = run; });
  state.endSession();
  load?.();
  expect(calls).toBe(1);
});
