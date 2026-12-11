import { getUserClaims } from "./auth";
import { configureSessionDrafts } from "./session-draft";
import { loadCurrentUser } from "./profile-data";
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
    // 草稿命名空间绑定用户+工作区（P0 保全链）；换账号在此清除他人草稿。
    const subject = snapshot.currentUser?.subject;
    const dbName = snapshot.currentWorkspace?.dbName;
    if (subject && dbName) {
      configureSessionDrafts(subject, dbName);
    }
  },
});

export async function enterWorkspace(input: EnterWorkspaceInput): Promise<void> {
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
