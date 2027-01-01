import { getWebRuntimeConfig } from "../runtime-config";
import { clearBooks } from "./auth";
import { referenceCache } from "./reference-cache.svelte";
import { loginLoop } from "./login-loop";
import { getToken, getUserClaims, refresh } from "./auth";
import { activateRecordDraftSession, configureSessionDrafts, resetSessionDraftNamespace, retireRecordDraftSession } from "./session-draft";
import { browserTabSession } from "./browser-tab-session";
import { loadCurrentUser } from "./profile-data";
import { configureRenewalCapture, invalidateRenewal } from "./auth";
import { atomicRescopeRenewal, workspaceClaims } from "./renewal-rescope";
import { closeSurreal, connectSurreal, getSurreal } from "./surreal";
import { monitorMembership, type CurrentMembership, type MembershipChange } from "./workspace-membership";
import { api } from "./api";
import { monitorWorkspaceWriteState, type WorkspaceWriteStatus } from "./workspace-write-state";
import { createWorkspaceRecoveryNotice, type WorkspaceRecoveryNotice } from "./workspace-recovery-notice";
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

let membershipChange = $state<MembershipChange | null>(null);
let memberMonitor: ReturnType<typeof monitorMembership> | undefined;
export function getMembershipChange() { return membershipChange; }

let writeStatus = $state<WorkspaceWriteStatus>("checking");
let recoveryNotice = $state<WorkspaceRecoveryNotice>("none");
const reconnectNotice = createWorkspaceRecoveryNotice((notice) => { recoveryNotice = notice; });
export function getWorkspaceRecoveryNotice(): WorkspaceRecoveryNotice { return recoveryNotice; }
let writeMonitor: ReturnType<typeof monitorWorkspaceWriteState> | undefined;

export function isWorkspaceWriteLocked(): boolean {
  return writeStatus !== "writable";
}

export function getWorkspaceWriteStatus(): WorkspaceWriteStatus { return writeStatus; }

export function retryWorkspaceWriteStatus(): void { writeMonitor?.retry(); }

let lastRawUser: CurrentUser | null = null;
let lastRawWorkspace: CurrentWorkspace | null = null;

const state = createWorkspaceState({
  surrealUrl: getWebRuntimeConfig()?.surrealUrl ?? "",
  namespace: "main",
  connect: (input) => connectSurreal({
    ...input,
    async renewRejectedToken(previous) {
      if (previous === getToken()) await refresh({ force: true });
    },
  }),
  onAuthenticatedEntry: loginLoop.workspaceEntered,
  loadCurrentUser,
  onChange(snapshot) {
    // 仅在原始对象引用变化时写回 $state，避免 loadCurrentUser / connectionState
    // 变动时重新包装同一 workspace 对象，导致 Svelte 5 生成新的 Proxy 引用。
    if (snapshot.currentUser !== lastRawUser) {
      lastRawUser = snapshot.currentUser;
      reactive.currentUser = snapshot.currentUser;
    }
    if (snapshot.currentWorkspace !== lastRawWorkspace) {
      lastRawWorkspace = snapshot.currentWorkspace;
      reactive.currentWorkspace = snapshot.currentWorkspace;
    }
    reactive.connectionState = snapshot.connectionState;
    reconnectNotice.update(snapshot.connectionState, writeStatus);
    // 草稿命名空间绑定用户+工作区（P0 保全链）；换账号在此清除他人草稿。
    const subject = snapshot.currentUser?.subject;
    const dbName = snapshot.currentWorkspace?.dbName;
    if (subject && dbName) {
      configureSessionDrafts(subject, dbName);
    }
  },
});

// A switch response only proves ticket issuance. Bind readiness to the actual
// proxy, target, ticket and completed entry (including its initial write-state check).
let entryEpoch = 0;
let entered = $state.raw<{ conn: ReturnType<typeof getSurreal>; dbName: string; slug?: string } | null>(null);

browserTabSession?.subscribe(() => {
  entryEpoch++;
  entered = null;
  void closeSurreal().catch(() => {});
  retireRecordDraftSession();
}, { beforeCleanup: true });

browserTabSession?.subscribe(() => {
  memberMonitor?.stop();
  writeMonitor?.stop();
  writeStatus = "checking";
  membershipChange = null;
  reconnectNotice.reset();
  referenceCache.reset();
  resetSessionDraftNamespace();
  state.endSession();
});

/** Display the last authenticated workspace while its same proxy retries. Never an authorization/no-op check. */
export function getEnteredWorkspace(): CurrentWorkspace | null {
  const ws = getCurrentWorkspace();
  if (!entered || !ws?.slug || ws.slug !== entered.slug || ws.dbName !== entered.dbName) return null;
  const state = getConnectionState();
  try {
    if (getSurreal() !== entered.conn) return null;
    const status = entered.conn.status;
    return (state === "open" && status === "connected") || (state === "closing" && status === "reconnecting") ? ws : null;
  }
  catch { return null; }
}
export function isEnteredWorkspace(target: {slug: string; dbName: string}, token: string): boolean {
  if (!entered || entered.slug !== target.slug || entered.dbName !== target.dbName
    || reactive.currentWorkspace?.slug !== target.slug || reactive.currentWorkspace.dbName !== target.dbName
    || reactive.connectionState !== "open") return false;
  try { return entered.conn === getSurreal() && entered.conn.isAuthenticatedWith?.(token) === true; }
  catch { return false; }
}

export async function enterWorkspace(input: EnterWorkspaceInput): Promise<void> {
  if (browserTabSession?.check() || input.current && !input.current()) throw new DOMException("Workspace entry superseded", "AbortError");
  invalidateRenewal();
  reconnectNotice.reset();
  const epoch = ++entryEpoch;
  entered = null;
  let completed = false;
  const current = () => epoch === entryEpoch && (completed || !input.current || input.current());
  const assertCurrent = () => { if (!current()) throw new DOMException("Workspace entry superseded", "AbortError"); };
  memberMonitor?.stop();
  writeMonitor?.stop();
  writeStatus = "checking";
  // 先用登录身份显示默认名，连接建立后再读取工作区昵称。
  const user = input.user ?? (await getUserClaims(input.rawToken)) ?? undefined;
  assertCurrent();
  let loadProfile: (() => void) | undefined;
  await state.enterWorkspace({ ...input, user, current }, load => { loadProfile = load; });
  assertCurrent();
  referenceCache.reset();
  const conn = getSurreal();
  // 此时登录票与数据库 scope 已验证。只读请求可与写入状态确认并发，页面仍须等 ready。
  input.onConnected?.(conn);
  writeMonitor = monitorWorkspaceWriteState(conn, (status) => {
    if (!current()) return;
    writeStatus = status;
    reconnectNotice.update(reactive.connectionState, status);
  });
  await writeMonitor.ready;
  assertCurrent();
  if (getSurreal() !== conn || conn.status !== "connected") throw new Error("Workspace connection unavailable");
  entered = {conn, dbName: input.dbName, slug: input.slug};
  activateRecordDraftSession(browserTabSession?.draftRevision() ?? null);
  completed = true;
  // 写状态与成员监听优先，显示名使用登录信息，进入后再补读工作区昵称。
  setTimeout(() => { if (entered?.conn === conn && current()) loadProfile?.(); }, 0);
  membershipChange = null;
  if (user?.subject && (input.role === "admin" || input.role === "participant")) {
    memberMonitor = monitorMembership(conn, user.subject, input.role, (reason) => {
      if (epoch !== entryEpoch || entered?.conn !== conn) return;
      entered = null;
      membershipChange = reason;
      clearBooks();
      invalidateRenewal();
      writeMonitor?.stop();
      referenceCache.reset();
      // Close the retiring proxy, not an unrelated tab or a newly entered workspace.
      void conn.close().catch(() => {});
    }, async (signal): Promise<CurrentMembership> => {
      const current = () => {
        if (epoch !== entryEpoch || entered?.conn !== conn || signal.aborted) return false;
        const token = getToken();
        const scope = token ? workspaceClaims(token) : null;
        return !!token && scope?.sub === user.subject && scope?.ns === "main" && scope?.db === input.dbName
          && (scope?.ac === "admin" || scope?.ac === "participant") && conn.isAuthenticatedWith?.(token) === true;
      };
      if (!current()) return "unknown";
      const response = await api.api.session["workspace-membership"].$get({}, { init: { cache: "no-store", signal } });
      if (!response.ok || !current()) return "unknown";
      const result: { state?: unknown } | null = await response.json().catch(() => null);
      return current() && (result?.state === "admin" || result?.state === "participant" || result?.state === "removed")
        ? result.state : "unknown";
    });
  }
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
  return membershipChange ? null : reactive.currentWorkspace;
}

export function getConnectionState(): ConnectionState {
  return reactive.connectionState;
}


configureRenewalCapture((previous, subject) => {
  const lockedDbName = reactive.currentWorkspace?.dbName;
  if (!lockedDbName) return null;
  const claims = workspaceClaims(previous);
  if (!claims || claims.sub !== subject || claims.db !== lockedDbName || claims.ns !== "main"
      || typeof claims.iss !== "string" || !claims.iss || (claims.ac !== "admin" && claims.ac !== "participant")) return null;
  const expectedIssuer = claims.iss;
  const expectedAccess = claims.ac;
  try {
    const conn = getSurreal();
    const pin = conn.pinRenewal?.();
    if (!pin?.current()) return null;
    const current = () => reactive.currentWorkspace?.dbName === lockedDbName && pin.current();
    return { current, finish: (commit) => pin.finish(commit), rescope: (candidateToken, valid, signal) => atomicRescopeRenewal({
      candidateToken, lockedDbName, expectedSubject: subject, expectedNamespace: "main",
      expectedAccess, expectedIssuer, current: valid, signal,
      apiBase: (getWebRuntimeConfig()?.apiBaseUrl ?? "").replace(/\/+$/, ""),
      authenticateOnConnection: (token) => pin.authenticate(token, valid),
    }) };
  } catch { return null; }
});
