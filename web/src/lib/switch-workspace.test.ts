import { readInitialWorkspaces } from "./initial-workspaces";
import { describe, expect, test } from "bun:test";
import {
  createWorkspaceSwitcher,
  currentDbFromToken,
  tokenMatchesWorkspaceScope,
  tokenMatchesWorkspaceEntry,
  type SwitchDeps,
  type WorkspaceListItem,
} from "./switch-workspace";

/** 拼一个最小可解析的 JWT：仅 payload 段有意义。 */
function jwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64(payload)}.`;
}

const workspaces: WorkspaceListItem[] = [
  { slug: "alpha", name: "Alpha", dbName: "ws_alpha", role: "admin", lastSelectedAt: null },
  { slug: "beta", name: "Beta", dbName: "ws_beta", role: "participant", lastSelectedAt: null },
];

type SwitchResponse = { status: number; body: unknown };

function setup(overrides: Partial<SwitchDeps> & { switchResponses?: SwitchResponse[] } = {}) {
  const calls = {
    switch: [] as Array<{ workspaceSlug: string }>,
    storeToken: [] as Array<{ accessToken: string; expiresIn?: number | null }>,
    enter: [] as Array<{ rawToken: string; dbName: string; role?: string; slug?: string; name?: string }>,
    navigate: [] as string[],
  };

  const switchResponses = overrides.switchResponses ?? [{ status: 200, body: { ok: true, accessToken: jwt({ db: "ws_beta" }), expiresIn: 3600 } }];
  let switchIdx = 0;

  let token = overrides.getToken?.() ?? jwt({ db: "ws_alpha", ac: "admin", RL: ["Owner"] });

  const deps: SwitchDeps = {
    listWorkspaces:
      overrides.listWorkspaces ?? (async () => ({ workspaces, canCreate: false })),
    requestSwitch:
      overrides.requestSwitch ??
      (async (workspaceSlug) => {
        calls.switch.push({ workspaceSlug });
        const res = switchResponses[Math.min(switchIdx++, switchResponses.length - 1)];
        if (res.status === 200) return res.body as { ok: boolean; accessToken: string; expiresIn: number | null };
        const err = new Error(`HTTP ${res.status}`) as Error & { status: number };
        err.status = res.status;
        throw err;
      }),
    storeAccessToken:
      overrides.storeAccessToken ??
      ((accessToken, expiresIn) => {
        calls.storeToken.push({ accessToken, expiresIn });
        token = accessToken;
        return accessToken;
      }),
    enterWorkspace:
      overrides.enterWorkspace ??
      (async (input) => {
        calls.enter.push(input);
      }),
    getToken: overrides.getToken ?? (() => token),
    isEntered: overrides.isEntered ?? (() => false),
    navigate: overrides.navigate ?? ((url) => calls.navigate.push(url)),
  };

  return { switcher: createWorkspaceSwitcher(deps), calls };
}

describe("currentDbFromToken", () => {
  test("从 token 的 db claim 取当前 db", () => {
    expect(currentDbFromToken(jwt({ db: "ws_alpha" }))).toBe("ws_alpha");
  });

  test("无 token / 无 claim 时返回 null", () => {
    expect(currentDbFromToken(null)).toBeNull();
    expect(currentDbFromToken(jwt({ sub: "u" }))).toBeNull();
    expect(currentDbFromToken("not-a-jwt")).toBeNull();
  });
});

describe("tokenMatchesWorkspaceScope", () => {
  test("db、ac 与数组 RL 全部匹配时才接受管理员 scope", () => {
    expect(tokenMatchesWorkspaceScope(
      jwt({ db: "ws_alpha", ac: "admin", RL: ["Owner"] }),
      workspaces[0],
    )).toBe(true);
  });

  test("拒绝 IdP 初始登录的字符串 role，避免把未交换 token 交给 SurrealDB", () => {
    expect(tokenMatchesWorkspaceScope(
      jwt({ db: "ws_alpha", ac: "admin", RL: "owner" }),
      workspaces[0],
    )).toBe(false);
  });

  test("普通成员必须匹配 participant access 与 Editor role", () => {
    expect(tokenMatchesWorkspaceScope(
      jwt({ db: "ws_beta", ac: "participant", RL: ["Editor"] }),
      workspaces[1],
    )).toBe(true);
    expect(tokenMatchesWorkspaceScope(
      jwt({ db: "ws_beta", ac: "admin", RL: ["Owner"] }),
      workspaces[1],
    )).toBe(false);
  });
});

describe("loadWorkspaces", () => {
  test("返回列表，并只标记已实际进入的 db 为 current", async () => {
    const { switcher } = setup({isEntered: (ws) => ws.slug === "alpha"});
    const result = await switcher.loadWorkspaces();

    expect(result.workspaces).toEqual(workspaces);
    expect(result.currentDbName).toBe("ws_alpha");
    expect(result.canCreate).toBe(false);
  });

  test("canCreate 来自后端 listWorkspaces 响应，而非 token claim", async () => {
    const { switcher } = setup({
      listWorkspaces: async () => ({ workspaces, canCreate: true }),
    });
    const result = await switcher.loadWorkspaces();

    expect(result.canCreate).toBe(true);
  });
});

describe("switchWorkspace", () => {
  test("成功路径：POST switch → storeAccessToken → enterWorkspace 新 db → URL 更新 /w/<slug>", async () => {
    const { switcher, calls } = setup();

    const result = await switcher.switchWorkspace("beta");

    expect(result.ok).toBe(true);
    expect(calls.switch).toEqual([{ workspaceSlug: "beta" }]);
    expect(calls.storeToken).toHaveLength(1);
    expect(calls.enter).toHaveLength(1);
    // 后端返回的新 token 的 db 是 ws_beta，用新 token 连新库
    expect(calls.enter[0]).toMatchObject({
      dbName: "ws_beta",
      role: "participant",
      slug: "beta",
      name: "Beta",
    });
    expect(calls.navigate).toEqual(["/w/beta"]);
  });

  test("已在目标 workspace 时短路：不调 switch / storeAccessToken / enter", async () => {
    const { switcher, calls } = setup({isEntered: (ws) => ws.slug === "alpha"});
    // token 当前 db 已是 ws_alpha
    const result = await switcher.switchWorkspace("alpha");

    expect(result.ok).toBe(true);
    expect(result.noop).toBe(true);
    expect(calls.switch).toHaveLength(0);
    expect(calls.storeToken).toHaveLength(0);
    expect(calls.enter).toHaveLength(0);
  });

  test("后端 403：不 storeAccessToken、不 enter，旧连接保持，结果含 forbidden", async () => {
    const { switcher, calls } = setup({
      switchResponses: [{ status: 403, body: { error: "workspace-forbidden" } }],
    });

    const result = await switcher.switchWorkspace("beta");

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("forbidden");
    expect(calls.switch).toEqual([{ workspaceSlug: "beta" }]);
    expect(calls.storeToken).toHaveLength(0);
    expect(calls.enter).toHaveLength(0);
    expect(calls.navigate).toHaveLength(0);
  });

  test("后端 401：返回 refresh-failed，不 storeAccessToken、不 enter", async () => {
    const { switcher, calls } = setup({
      switchResponses: [{ status: 401, body: { error: "oidc-expired" } }],
    });

    const result = await switcher.switchWorkspace("beta");

    expect(result).toEqual({ ok: false, reason: "refresh-failed" });
    expect(calls.switch).toEqual([{ workspaceSlug: "beta" }]);
    expect(calls.storeToken).toHaveLength(0);
    expect(calls.enter).toHaveLength(0);
    expect(calls.navigate).toHaveLength(0);
  });

  test("未知 slug（不在列表）：直接返回 forbidden，不打后端", async () => {
    const { switcher, calls } = setup();

    const result = await switcher.switchWorkspace("ghost");

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("forbidden");
    expect(calls.switch).toHaveLength(0);
  });

  test("storeAccessToken 返回 null（token 响应无效）：不 enter，结果含 refresh-failed", async () => {
    const { switcher, calls } = setup({
      storeAccessToken: () => null,
    });

    const result = await switcher.switchWorkspace("beta");

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("refresh-failed");
    expect(calls.enter).toHaveLength(0);
  });
});

describe("bootstrapWorkspace — 页面加载/刷新后建立直连", () => {
  test("只读管理员票可作为新票或已选票进入原工作区", async () => {
    const identity = { sub: "member-a", iss: "local", exp: Math.floor(Date.now() / 1000) + 300 };
    const scope = { ...identity, ns: "main", db: "ws_alpha", ac: "admin", RL: ["Viewer"] };
    const token = jwt(scope);
    const target = workspaces[0]!;
    expect(tokenMatchesWorkspaceScope(token, target)).toBe(false);
    for (const invalid of [
      { db: "ws_beta" }, { ns: "other" }, { ac: "participant" }, { RL: ["Editor"] },
      { RL: ["Viewer", "Owner"] }, { RL: "Viewer" }, { RL: [] },
    ]) expect(tokenMatchesWorkspaceEntry(jwt({ ...scope, ...invalid }), target)).toBe(false);
    expect(tokenMatchesWorkspaceEntry(jwt({ ...scope, ac: "participant", db: "ws_beta" }), workspaces[1]!)).toBe(false);
    for (const ticket of [null, { accessToken: token, expiresIn: 299 }]) {
      const { switcher, calls } = setup({ getToken: () => ticket ? jwt(identity) : token });
      await expect(switcher.bootstrapWorkspace("alpha", undefined, async () => ({
        kind: "selected", target, ticket,
      }))).resolves.toEqual({ ok: true, slug: "alpha" });
      expect(calls.enter[0]).toMatchObject({ dbName: "ws_alpha", role: "admin", rawToken: token });
      expect(calls.switch).toHaveLength(0);
    }
  });

  test("合并启动的一张同行目标票直接连库，之后的用户切库仍走老路径", async () => {
    const identity = { sub: "member-a", iss: "local", exp: Math.floor(Date.now() / 1000) + 300 };
    const token = jwt({ ...identity, ns: "main", db: "ws_beta", ac: "participant", RL: ["Editor"] });
    const { switcher, calls } = setup({ getToken: () => jwt(identity) });
    const onConnected = () => {};
    await expect(switcher.bootstrapWorkspace("beta", undefined, async () => ({
      kind: "selected", target: workspaces[1]!, ticket: { accessToken: token, expiresIn: 299 },
    }), onConnected)).resolves.toEqual({ ok: true, slug: "beta" });
    expect(calls.storeToken).toEqual([{ accessToken: token, expiresIn: 299 }]);
    expect(calls.enter[0]).toMatchObject({ dbName: "ws_beta", role: "participant", onConnected });
    expect(calls.switch).toHaveLength(0);
  });

  test("合并结果来自另一个主体、目标、作用域或更长票期均不落盘、不连库、不回退换票", async () => {
    const identity = { sub: "member-a", iss: "local", exp: Math.floor(Date.now() / 1000) + 300 };
    const scoped = { ...identity, ns: "main", db: "ws_beta", ac: "participant", RL: ["Editor"] };
    for (const probe of [
      { claims: { ...scoped, sub: "member-b" }, target: workspaces[1]! },
      { claims: { ...scoped, db: "ws_alpha" }, target: workspaces[1]! },
      { claims: { ...scoped, ns: "company" }, target: workspaces[1]! },
      { claims: { ...scoped, exp: identity.exp + 1 }, target: workspaces[1]! },
      { claims: { ...scoped, exp: identity.exp - 301 }, target: workspaces[1]! },
      { claims: { ...scoped, RL: ["Editor", "Owner"] }, target: workspaces[1]! },
      { claims: scoped, target: { ...workspaces[1]!, slug: "other" } },
      { claims: scoped, target: { ...workspaces[1]!, role: "admin" as const } },
    ]) {
      const { switcher, calls } = setup({ getToken: () => jwt(identity) });
      await expect(switcher.bootstrapWorkspace("beta", undefined, async () => ({
        kind: "selected", target: probe.target, ticket: { accessToken: jwt(probe.claims), expiresIn: 299 },
      }))).resolves.toEqual({ ok: false, reason: "forbidden", noStartupReplay: true });
      expect(calls.storeToken).toHaveLength(0);
      expect(calls.enter).toHaveLength(0);
      expect(calls.switch).toHaveLength(0);
    }
  });

  test("合并接口失败不盲目退回旧换票；空页不能替换明确指定的目标", async () => {
    const { switcher, calls } = setup();
    await expect(switcher.bootstrapWorkspace(undefined, undefined, async () => ({ kind: "failed", reason: "error" })))
      .resolves.toEqual({ ok: false, reason: "error", noStartupReplay: true });
    await expect(switcher.bootstrapWorkspace("beta", undefined, async () => ({ kind: "empty", canCreate: true })))
      .resolves.toEqual({ ok: false, reason: "forbidden" });
    expect(calls.switch).toHaveLength(0);
    expect(calls.enter).toHaveLength(0);
  });
  test("URL slug 即当前 token db：直接用现有 token enter（不 switch/refresh/navigate）", async () => {
    const { switcher, calls } = setup();

    const result = await switcher.bootstrapWorkspace("alpha");

    expect(result.ok).toBe(true);
    expect(result.slug).toBe("alpha");
    expect(calls.switch).toHaveLength(0);
    expect(calls.storeToken).toHaveLength(0);
    expect(calls.enter).toHaveLength(1);
    expect(calls.enter[0]).toMatchObject({ dbName: "ws_alpha", role: "admin", slug: "alpha", name: "Alpha" });
    expect(calls.navigate).toHaveLength(0);
  });

  test("跨库回跳换票后用目标票连目标库，保留浏览器原地址", async () => {
    const ticket = jwt({ ns: "main", db: "ws_beta", ac: "participant", RL: ["Editor"] });
    const { switcher, calls } = setup({
      switchResponses: [{ status: 200, body: { ok: true, accessToken: ticket, expiresIn: 3600 } }],
    });

    const result = await switcher.bootstrapWorkspace("beta");

    expect(result.ok).toBe(true);
    expect(result.slug).toBe("beta");
    expect(calls.switch).toEqual([{ workspaceSlug: "beta" }]);
    expect(calls.storeToken).toHaveLength(1);
    expect(calls.enter[0]).toMatchObject({ rawToken: ticket, dbName: "ws_beta", role: "participant" });
    expect(calls.navigate).toEqual([]);
    expect(calls.enter).toHaveLength(1);
  });

  test("URL slug 与 token db 相同但 ac/RL 未交换：仍走完整 scope exchange", async () => {
    const { switcher, calls } = setup({
      getToken: () => jwt({ db: "ws_alpha", ac: "madocs", RL: "owner" }),
      switchResponses: [{
        status: 200,
        body: {
          ok: true,
          accessToken: jwt({ db: "ws_alpha", ac: "admin", RL: ["Owner"] }),
          expiresIn: 3600,
        },
      }],
    });

    const result = await switcher.bootstrapWorkspace("alpha");

    expect(result).toEqual({ ok: true, slug: "alpha" });
    expect(calls.switch).toEqual([{ workspaceSlug: "alpha" }]);
    expect(calls.storeToken).toHaveLength(1);
    expect(calls.navigate).toEqual([]);
    expect(calls.enter).toHaveLength(1);
  });

  test("无 slug：用 token 当前 db 对应 workspace 建立直连", async () => {
    const { switcher, calls } = setup();

    const result = await switcher.bootstrapWorkspace();

    expect(result.ok).toBe(true);
    expect(result.slug).toBe("alpha");
    expect(calls.enter).toHaveLength(1);
    expect(calls.enter[0]).toMatchObject({ dbName: "ws_alpha", slug: "alpha" });
  });

  test("无 slug 且 token 无 db claim：落到首个 workspace 并 switch", async () => {
    const { switcher, calls } = setup({
      getToken: () => jwt({ sub: "u" }),
    });

    const result = await switcher.bootstrapWorkspace();

    expect(result.ok).toBe(true);
    expect(result.slug).toBe("alpha");
    expect(calls.switch).toEqual([{ workspaceSlug: "alpha" }]);
  });

  test("列表为空且非 system admin：none + canCreate=false，不 enter", async () => {
    const { switcher, calls } = setup({
      listWorkspaces: async () => ({ workspaces: [], canCreate: false }),
    });

    const result = await switcher.bootstrapWorkspace("alpha");

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("none");
    if (result.reason !== "none") throw new Error("unreachable");
    expect(result.canCreate).toBe(false);
    expect(calls.enter).toHaveLength(0);
  });

  test("列表为空但 system admin：none + canCreate=true（引导创建首个 workspace）", async () => {
    const { switcher } = setup({
      listWorkspaces: async () => ({ workspaces: [], canCreate: true }),
    });

    const result = await switcher.bootstrapWorkspace();

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.reason).toBe("none");
    if (result.reason !== "none") throw new Error("unreachable");
    expect(result.canCreate).toBe(true);
  });

  test("URL slug 不在权威列表：forbidden", async () => {
    const { switcher } = setup();

    const result = await switcher.bootstrapWorkspace("ghost");

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("forbidden");
  });
});

test("failed handshake after ticket save: retry reuses ticket but really enters before navigation", async () => {
  let attempts=0, live=false;
  const {switcher,calls}=setup({
    switchResponses:[{status:200,body:{ok:true,accessToken:jwt({ns:"main",db:"ws_beta",ac:"participant",RL:["Editor"]}),expiresIn:300}}],
    enterWorkspace:async()=>{ if(++attempts===1) throw new Error("synthetic disconnect"); live=true; },
    isEntered:(ws)=>live && ws.slug==="beta",
  });
  await expect(switcher.switchWorkspace("beta")).rejects.toThrow("synthetic disconnect");
  expect((await switcher.loadWorkspaces()).currentDbName).toBeNull();
  expect(calls.navigate).toHaveLength(0);
  expect(await switcher.switchWorkspace("beta")).toEqual({ok:true});
  expect(attempts).toBe(2); expect(calls.switch).toHaveLength(1);
  expect(calls.navigate).toEqual(["/w/beta"]);
  expect((await switcher.loadWorkspaces()).currentDbName).toBe("ws_beta");
});

describe("首屏预读与工作区隔离", () => {
  test("只读一次，目标不同仍须换票，后续启动重新查询", async () => {
    let lists = 0;
    const list = async () => { lists++; return { workspaces, canCreate: false }; };
    const { switcher, calls } = setup({ listWorkspaces: list });
    const initial = readInitialWorkspaces(() => "fresh", list);
    expect(lists).toBe(1);
    expect(calls.enter).toHaveLength(0);
    expect(await switcher.bootstrapWorkspace("beta", initial)).toEqual({ ok: true, slug: "beta" });
    expect(lists).toBe(1);
    expect(calls.switch).toEqual([{ workspaceSlug: "beta" }]);
    expect(calls.enter[0]?.dbName).toBe("ws_beta");
    await switcher.bootstrapWorkspace("alpha", initial);
    expect(lists).toBe(2);
  });

  test("无新鲜票不发请求，预读失败仍走登录后的正常查询", async () => {
    let requests = 0;
    const fail = async () => { requests++; throw new Error("offline"); };
    expect(readInitialWorkspaces(() => null, fail)).toBeUndefined();
    expect(requests).toBe(0);
    const { switcher } = setup();
    expect(await switcher.bootstrapWorkspace("alpha", readInitialWorkspaces(() => "fresh", fail)))
      .toEqual({ ok: true, slug: "alpha" });
    expect(requests).toBe(1);
  });

  test("请求中换票丢弃旧列表，不能按旧权限连库", async () => {
    let token = "first";
    const initial = readInitialWorkspaces(() => token, async () => ({ workspaces, canCreate: true }));
    const { switcher, calls } = setup({ listWorkspaces: async () => ({ workspaces: [], canCreate: false }) });
    const result = switcher.bootstrapWorkspace("alpha", initial);
    token = "second";
    expect(await result).toEqual({ ok: false, reason: "none", canCreate: false });
    expect(calls.enter).toHaveLength(0);
  });
});

describe("workspace entry generation", () => {
  test("bootstrap reuses only a completed connection matching the selected target", async () => {
    const existing = setup({ isEntered: (target) => target.slug === "alpha" });
    await expect(existing.switcher.bootstrapWorkspace("alpha")).resolves.toEqual({ ok: true, slug: "alpha" });
    expect(existing.calls.enter).toHaveLength(0);
    expect(existing.calls.switch).toHaveLength(0);
    const notEntered = setup({ isEntered: () => false });
    await expect(notEntered.switcher.bootstrapWorkspace("alpha")).resolves.toEqual({ ok: true, slug: "alpha" });
    expect(notEntered.calls.enter).toHaveLength(1);
  });

  for (const failure of [false, true]) {
    test(`abandoned list result ${failure ? "failure" : "success"} does not enter or select`, async () => {
      const delayed = Promise.withResolvers<{ workspaces: WorkspaceListItem[]; canCreate: boolean }>();
      let current = true;
      const { switcher, calls } = setup({ listWorkspaces: () => delayed.promise });
      const pending = switcher.bootstrapWorkspace("beta", undefined, undefined, undefined, () => current);
      await Promise.resolve();
      await Promise.resolve();
      current = false;
      if (failure) delayed.reject(new Error("fixture list failed"));
      else delayed.resolve({ workspaces, canCreate: false });
      await expect(pending).rejects.toThrow();
      expect(calls.switch).toHaveLength(0);
      expect(calls.storeToken).toHaveLength(0);
      expect(calls.enter).toHaveLength(0);
    });
  }

  test("a superseded selection receipt is not applied after it returns", async () => {
    const delayed = Promise.withResolvers<Awaited<ReturnType<SwitchDeps["requestSwitch"]>>>();
    const requested = Promise.withResolvers<void>();
    let current = true;
    const { switcher, calls } = setup({ requestSwitch: () => {
      requested.resolve();
      return delayed.promise;
    } });
    const pending = switcher.bootstrapWorkspace("beta", undefined, undefined, undefined, () => current);
    await requested.promise;
    current = false;
    delayed.resolve({ ok: true, accessToken: jwt({ db: "ws_beta", ac: "participant", RL: ["Editor"] }), expiresIn: 3600 });
    await expect(pending).rejects.toThrow("Workspace entry superseded");
    expect(calls.storeToken).toHaveLength(0);
    expect(calls.enter).toHaveLength(0);
  });
});

test("首次进入在直连认证后预读第二次列表，只有目标导航可消费一次，撤权立即生效", async () => {
  let reads = 0;
  let boot: Promise<import("./switch-workspace").BootstrapResult> | undefined;
  const { switcher } = setup({
    listWorkspaces: async () => ({ workspaces: ++reads === 1 ? workspaces : [workspaces[0]!], canCreate: false }),
    enterWorkspace: async ({ onConnected }) => {
      expect(reads).toBe(1);
      onConnected?.({} as import("./surreal").SurrealConn);
      expect(reads).toBe(2);
    },
    navigate: () => {
      expect(switcher.takeNavigationList("alpha")).toBeUndefined();
      const initial = switcher.takeNavigationList("beta");
      expect(initial).toBeDefined();
      expect(switcher.takeNavigationList("beta")).toBeUndefined();
      boot = switcher.bootstrapWorkspace("beta", initial);
    },
  });
  expect(await switcher.switchWorkspace("beta", true)).toEqual({ ok: true });
  expect(await boot).toEqual({ ok: false, reason: "forbidden" });
  expect(reads).toBe(2);
});
