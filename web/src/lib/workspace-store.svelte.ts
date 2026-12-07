import { getUserClaims } from "./auth";
import { loadCurrentUser } from "./profile-data";
import { connectSurreal, getSurreal, setWorkspaceWriteLocked } from "./surreal";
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

let writeLocked = $state(false);
let monitorWriteState: (() => void) | undefined;

function trackWriteState() {
  monitorWriteState?.();
  const connection = getSurreal();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let revision = 0;

  async function refresh() {
    const current = ++revision;
    try {
      const [entitlement] = await connection.query<{ hosted: boolean; writable_until?: unknown }>(
        "SELECT hosted, writable_until FROM workspace_write_state:current;",
      );
      if (stopped || current !== revision) return;
      const until = Date.parse(String(entitlement?.writable_until ?? ""));
      writeLocked = entitlement?.hosted === true && !(until > Date.now());
      setWorkspaceWriteLocked(connection, writeLocked);
      clearTimeout(timer);
      if (entitlement?.hosted && until > Date.now()) {
        timer = setTimeout(() => { void refresh(); }, Math.min(until - Date.now(), 2_147_483_647));
      }
    } catch {
      // 连接恢复后重新读取；不因临时读取失败清空已知只读状态。
    }
  }

  const off = connection.subscribe("connected", () => { void refresh(); });
  void connection.liveTable("workspace_write_state", () => { void refresh(); }).then((cancel) => {
    if (stopped) cancel();
    else unsubscribe = cancel;
  }).catch(() => undefined);
  monitorWriteState = () => {
    stopped = true;
    clearTimeout(timer);
    off();
    unsubscribe?.();
  };
  return refresh();
}

export function isWorkspaceWriteLocked(): boolean {
  return writeLocked;
}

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
  // 先用登录身份显示默认名，连接建立后再读取工作区昵称。
  const user = input.user ?? (await getUserClaims(input.rawToken)) ?? undefined;
  await state.enterWorkspace({ ...input, user });
  writeLocked = false;
  await trackWriteState();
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
