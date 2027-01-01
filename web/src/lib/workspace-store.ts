import type { TokenUserClaims } from "./auth";
import type { CurrentUserProfile } from "./profile-data";
import type { SurrealConn, SurrealConnectInput } from "./surreal";

export type ConnectionState = "open" | "closing" | "closed";

export type CurrentUser = TokenUserClaims & {
  /** 工作区 user.display_name 的镜像，供首页与侧栏显示。 */
  displayName?: string | null;
};

export type CurrentWorkspace = {
  /** Filled by the Workspace Scope Module (issue 05); token only carries the db. */
  slug?: string;
  name?: string;
  dbName: string;
  role?: string;
};

export type EnterWorkspaceInput = {
  onConnected?: (connection: SurrealConn) => void;
  current?: () => boolean;
  rawToken: string;
  dbName: string;
  user?: CurrentUser;
  role?: string;
  slug?: string;
  name?: string;
};

export type WorkspaceSnapshot = {
  currentUser: CurrentUser | null;
  currentWorkspace: CurrentWorkspace | null;
  connectionState: ConnectionState;
};

export type WorkspaceStateOptions = {
  surrealUrl: string;
  namespace: string;
  connect: (input: SurrealConnectInput) => Promise<SurrealConn>;
  loadCurrentUser?: (conn: SurrealConn) => Promise<Pick<CurrentUserProfile, "displayName" | "email"> | null>;
  onAuthenticatedEntry?: () => void;
  /** Notified after any field changes, so a reactive (runes) layer can mirror it. */
  onChange?: (snapshot: WorkspaceSnapshot) => void;
};

export type WorkspaceState = {
  readonly currentUser: CurrentUser | null;
  readonly currentWorkspace: CurrentWorkspace | null;
  readonly connectionState: ConnectionState;
  enterWorkspace(input: EnterWorkspaceInput, deferProfile?: (load: () => void) => void): Promise<void>;
  endSession(): void;
  /** 个人中心保存 display_name 后回写，让首页和侧栏同步刷新。 */
  setCurrentUserDisplayName(displayName: string | null): void;
  /** 工作区设置保存 name 后回写，让侧栏、标题等消费方同步刷新；未签入时 no-op。 */
  setCurrentWorkspaceName(name: string): void;
};

export function createWorkspaceState(options: WorkspaceStateOptions): WorkspaceState {
  let currentUser: CurrentUser | null = null;
  let currentWorkspace: CurrentWorkspace | null = null;
  let connectionState: ConnectionState = "closed";
  let profileRevision = 0;
  let unsubscribe: Array<() => void> = [];

  function emitChange(): void {
    options.onChange?.({ currentUser, currentWorkspace, connectionState });
  }

  function setConnectionState(next: ConnectionState): void {
    connectionState = next;
    emitChange();
  }

  function trackConnection(conn: SurrealConn): void {
    for (const off of unsubscribe) off();
    unsubscribe = [
      conn.subscribe("connected", () => setConnectionState("open")),
      conn.subscribe("reconnecting", () => setConnectionState("closing")),
      conn.subscribe("disconnected", () => setConnectionState("closed")),
    ];
  }

  return {
    get currentUser() {
      return currentUser;
    },
    get currentWorkspace() {
      return currentWorkspace;
    },
    get connectionState() {
      return connectionState;
    },
    async enterWorkspace(input, deferProfile) {
      if (input.current && !input.current()) throw new DOMException("Workspace entry superseded", "AbortError");
      const workspace: CurrentWorkspace = {
        dbName: input.dbName,
        ...(input.role === undefined ? {} : { role: input.role }),
        ...(input.slug === undefined ? {} : { slug: input.slug }),
        ...(input.name === undefined ? {} : { name: input.name }),
      };
      const conn = await options.connect({
        url: options.surrealUrl,
        rawToken: input.rawToken,
        namespace: options.namespace,
        dbName: workspace.dbName,
      });
      if (input.current && !input.current()) {
        void conn.close().catch(() => {});
        throw new DOMException("Workspace entry superseded", "AbortError");
      }
      trackConnection(conn);

      currentUser = input.user ?? null;
      currentWorkspace = workspace;
      const revision = ++profileRevision;
      setConnectionState("open");
      options.onAuthenticatedEntry?.();
      const valid = () => revision === profileRevision && (!input.current || input.current());
      const load = () => {
        if (!valid()) return;
        void options.loadCurrentUser?.(conn).then((profile) => {
          if (!profile || !valid()) return;
          currentUser = { ...currentUser, email: profile.email, displayName: profile.displayName };
          emitChange();
        }).catch(() => { /* 读取失败时继续使用登录身份派生默认名。 */ });
      };
      if (deferProfile) deferProfile(load);
      else load();
    },
    endSession() {
      profileRevision++;
      for (const off of unsubscribe) off();
      unsubscribe = [];
      currentUser = null;
      currentWorkspace = null;
      setConnectionState("closed");
    },
    setCurrentUserDisplayName(displayName) {
      // 即使 currentUser 尚未从 token 初始化（解析失败的兜底），保存后也要让消费方
      // 拿到新昵称，因此 null 时新建一个仅含 displayName 的最小用户对象。
      profileRevision++;
      currentUser = { ...(currentUser ?? {}), displayName };
      emitChange();
    },
    setCurrentWorkspaceName(name) {
      if (!currentWorkspace) return;
      currentWorkspace = { ...currentWorkspace, name };
      emitChange();
    },
  };
}
