import { getUserClaims } from "./auth";
import { loadCurrentUser } from "./profile-data";
import { configureRenewalRescoper, getToken } from "./auth";
import { atomicRescopeRenewal } from "./renewal-rescope";
import { connectSurreal, getSurreal } from "./surreal";
import { monitorWorkspaceWriteState, type WorkspaceWriteStatus } from "./workspace-write-state";
import {
  createWorkspaceState,
  type ConnectionState,
  type CurrentUser,
  type CurrentWorkspace,
  type EnterWorkspaceInput,
} from "./workspace-store";

/**
 * Reactive mirror of the workspace logic layer. The plain `createWorkspaceState`
 * holds the real logic (and is unit-tested); this file only republishes its
 * snapshots into Svelte 5 runes so components update.
 */
const reactive = $state<{
  currentUser: CurrentUser | null;
  currentWorkspace: CurrentWorkspace | null;
  connectionState: ConnectionState;
}>({
  currentUser: null,
  currentWorkspace: null,
  connectionState: "closed",
});

let writeStatus = $state<WorkspaceWriteStatus>("checking");
let writeMonitor: ReturnType<typeof monitorWorkspaceWriteState> | undefined;

export function isWorkspaceWriteLocked(): boolean {
  return writeStatus !== "writable";
}

export function getWorkspaceWriteStatus(): WorkspaceWriteStatus { return writeStatus; }

export function retryWorkspaceWriteStatus(): void { writeMonitor?.retry(); }

const state = createWorkspaceState({
  surrealUrl: import.meta.env.VITE_SURREAL_URL,
  namespace: "main",
  connect: connectSurreal,
  loadCurrentUser,
  onChange(snapshot) {
    reactive.currentUser = snapshot.currentUser;
    reactive.currentWorkspace = snapshot.currentWorkspace;
    reactive.connectionState = snapshot.connectionState;
  },
});

export async function enterWorkspace(input: EnterWorkspaceInput): Promise<void> {
  invalidateRenewalRescope();
  writeMonitor?.stop();
  writeStatus = "checking";
  // 先用登录身份显示默认名，连接建立后再读取工作区昵称。
  const user = input.user ?? (await getUserClaims(input.rawToken)) ?? undefined;
  await state.enterWorkspace({ ...input, user });
  writeMonitor = monitorWorkspaceWriteState(getSurreal(), (status) => { writeStatus = status; });
  await writeMonitor.ready;
}

export function setCurrentUserDisplayName(displayName: string | null): void {
  state.setCurrentUserDisplayName(displayName);
}

export function setCurrentWorkspaceName(name: string): void {
  state.setCurrentWorkspaceName(name);
}

export function getCurrentUser(): CurrentUser | null {
  return reactive.currentUser;
}

export function getCurrentWorkspace(): CurrentWorkspace | null {
  return reactive.currentWorkspace;
}

export function getConnectionState(): ConnectionState {
  return reactive.connectionState;
}


// ---------------------------------------------------------------------------
// 静默续期原子重签接线（P0）
// 开关：VITE_RENEWAL_RESCOPE=on 才启用（默认关闭——未启用时续期票不落会话，
// 旧票耗尽后安全退场登录，绝不使用错误 scope 的票）。
// 代际作废：切工作区/登出/新续期都会作废旧在途回调——每步异步后复查代际。
// 单飞+退避：同标签同时只有一趟重签；失败后退避，避免每周期锤击端点。
// ---------------------------------------------------------------------------

const RENEWAL_RESCOPE_ENABLED = ((import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_RENEWAL_RESCOPE ?? "") === "on";

let rescopeGeneration = 0;
let rescopeInflight: Promise<void> | null = null;
let rescopeBackoffUntil = 0;
const RESCOPE_BACKOFF_MS = 30_000;
// 确定性拒绝（撤权/撤 IdP 登记即总闸）长退避 30 分钟——不每分钟敲 IdP。
const RESCOPE_REJECT_BACKOFF_MS = 30 * 60_000;

/** 切工作区/登出时作废在途重签回调。 */
export function invalidateRenewalRescope(): void {
  rescopeGeneration += 1;
}

if (RENEWAL_RESCOPE_ENABLED) {
  configureRenewalRescoper(async (candidateToken) => {
    // 目标库在续期发起时锁定——不是拿到候选票后才读。
    const lockedDbName = reactive.currentWorkspace?.dbName ?? null;
    if (!lockedDbName) return { kind: "failed" };
    const generation = rescopeGeneration;
    const current = () => generation === rescopeGeneration && reactive.currentWorkspace?.dbName === lockedDbName;

    // 单飞：在途未结即复用失败语义（下周期再来）；退避窗口内直接失败。
    if (rescopeInflight || Date.now() < rescopeBackoffUntil) return { kind: "failed" };
    // reject 与 failed 的退避时长在收尾处分档。

    let result: { kind: "ok"; accessToken: string; expiresIn: number | null } | { kind: "failed" } | { kind: "rejected" } = { kind: "failed" };
    const run = (async () => {
      const viteEnv = (import.meta as ImportMeta & { env?: { VITE_API_BASE_URL?: string } }).env;
      const configured = viteEnv?.VITE_API_BASE_URL?.trim();
      const base = configured && configured !== "/" ? configured.replace(/\/+$/, "") : window.location.origin;

      // 当前连接的 authenticate 入口——引擎层面验证票可用。
      let conn: ReturnType<typeof getSurreal> | null = null;
      try { conn = getSurreal(); } catch { conn = null; }
      if (!conn || !current()) return;

      const { parseUserFromToken } = await import("./auth");
      const subject = parseUserFromToken(getToken())?.subject ?? parseUserFromToken(candidateToken)?.subject;
      if (!subject) return;

      const rescope = await atomicRescopeRenewal({
        candidateToken,
        lockedDbName,
        expectedNamespace: "main",
        expectedSubject: subject,
        apiBase: base,
        authenticateOnConnection: async (token) => {
          if (!current()) throw new DOMException("workspace generation superseded", "AbortError");
          return conn!.authenticate(token);
        },
      });
      // 异步返回后复查代际——过期结果一律弃。
      if (!current()) return;
      result = rescope;
    })();

    rescopeInflight = run;
    try {
      await run;
    } finally {
      if (rescopeInflight === run) rescopeInflight = null;
    }
    const finalKind: string = result.kind;
    if (finalKind === "rejected") {
      rescopeBackoffUntil = Date.now() + RESCOPE_REJECT_BACKOFF_MS;
    } else if (finalKind === "failed") {
      rescopeBackoffUntil = Date.now() + RESCOPE_BACKOFF_MS;
    }
    return result;
  });
}
