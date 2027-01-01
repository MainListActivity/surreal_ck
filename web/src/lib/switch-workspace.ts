import { readInitialWorkspaces, type InitialWorkspaces } from "./initial-workspaces";
import type { InitialStartup } from "./startup-workspace";
import type {
  ListWorkspacesResponse,
  SwitchWorkspaceResponse,
  WorkspaceListItem,
} from "@surreal-ck/shared/dto";
import type { EnterWorkspaceInput } from "./workspace-store";
import { WorkspaceSelectionUnconfirmed } from "./workspace-selection-receipt";
import { noteWorkspaceEntryFailure, workspaceEntryFailureCategory } from "./workspace-entry-error";
import type { WorkspaceEntryFailureCategory } from "@surreal-ck/shared/rum-error-core";

export type { ListWorkspacesResponse, WorkspaceListItem };

export type LoadWorkspacesResult = {
  workspaces: WorkspaceListItem[];
  /** 已经在本标签认证并成功进入的目标库；单有一张票不算。 */
  currentDbName: string | null;
  /** 是否显示「新建 workspace」按钮，权威来自后端 `canCreate`。 */
  canCreate: boolean;
};

export type SwitchResult =
  | { ok: true; noop?: boolean }
  | { ok: false; reason: "forbidden" | "refresh-failed" | "error" | "result-unknown"; message?: string };

/** 页面加载/刷新后建立直连的结果；ok 时带最终进入的 slug。 */
export type BootstrapResult =
  | { ok: true; slug: string }
  // 没有任何可用 workspace；canCreate 决定是引导创建还是提示联系管理员邀请。
  | { ok: false; reason: "none"; canCreate: boolean }
  | { ok: false; reason: "forbidden" | "refresh-failed" | "error" | "result-unknown"; message?: string; noStartupReplay?: true; category?: WorkspaceEntryFailureCategory };


export type SwitchResponse = SwitchWorkspaceResponse;

/**
 * switch-workspace 的全部外部依赖；注入以便单测，默认绑定到模块级单例。
 */
export type SwitchDeps = {
  listWorkspaces(): Promise<ListWorkspacesResponse>;
  requestSwitch(workspaceSlug: string): Promise<SwitchResponse>;
  storeAccessToken(accessToken: string, expiresIn?: number | null): string | null;
  enterWorkspace(input: EnterWorkspaceInput): Promise<void>;
  getToken(): string | null;
  navigate(url: string): void;
  isEntered(target: WorkspaceListItem, token: string): boolean;
};

export type WorkspaceSwitcher = {
  loadWorkspaces(): Promise<LoadWorkspacesResult>;
  takeNavigationList(slug: string): InitialWorkspaces | undefined;
  switchWorkspace(slug: string, prepareList?: boolean): Promise<SwitchResult>;
  /**
   * 页面加载/刷新后，按 URL slug（或 token 当前 db / 首个 workspace）建立 SurrealDB 直连。
   * switchWorkspace 在「已在目标」时短路不连库，故进入页面必须走这里把连接拉起来。
   */
  bootstrapWorkspace(slug?: string, initial?: InitialWorkspaces, startup?: InitialStartup, onConnected?: EnterWorkspaceInput["onConnected"], current?: () => boolean): Promise<BootstrapResult>;
};

const SURREAL_DB_CLAIM = "db";
const SURREAL_ACCESS_CLAIM = "ac";
const SURREAL_ROLES_CLAIM = "RL";

function decodeBase64UrlJson(value: string): unknown {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = globalThis.atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

export function decodeJwtPayload(token: string | null): Record<string, unknown> | null {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const decoded = decodeBase64UrlJson(payload);
    return decoded && typeof decoded === "object" ? (decoded as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 当前 token scope 指向的 workspace db（与列表项 `dbName` 比对得当前项）。 */
export function currentDbFromToken(token: string | null): string | null {
  const claim = decodeJwtPayload(token)?.[SURREAL_DB_CLAIM];
  return typeof claim === "string" ? claim : null;
}

/**
 * SurrealDB 的 JWT access 不只依赖 db，还依赖 ac 与数组形态的 RL。
 * IdP 的初始登录 token 可能已带同名 db，但仍是登录系统自己的 access/role；
 * 只有三项都匹配时才能跳过后端 scope exchange。
 */
export function tokenMatchesWorkspaceScope(
  token: string | null,
  workspace: Pick<WorkspaceListItem, "dbName" | "role">,
): boolean {
  return matchesScope(token, workspace, false);
}

// 仅工作区入口接受只读管理员票。需要普通管理员票的其他操作仍走原校验。
export function tokenMatchesWorkspaceEntry(
  token: string | null,
  workspace: Pick<WorkspaceListItem, "dbName" | "role">,
): boolean {
  return matchesScope(token, workspace, true);
}

function matchesScope(
  token: string | null,
  workspace: Pick<WorkspaceListItem, "dbName" | "role">,
  allowViewer: boolean,
): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload) return false;

  const expectedRole = workspace.role === "admin" ? "Owner" : "Editor";
  const roles = payload[SURREAL_ROLES_CLAIM];

  return (
    payload[SURREAL_DB_CLAIM] === workspace.dbName
    && payload[SURREAL_ACCESS_CLAIM] === workspace.role
    && Array.isArray(roles)
    && roles.length === 1
    && (roles[0] === expectedRole
      || (allowViewer && workspace.role === "admin" && payload.ns === "main" && roles[0] === "Viewer"))
  );
}

function errorStatus(error: unknown): number | null {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return null;
}

function assertCurrent(current?: () => boolean): void {
  if (current && !current()) throw new DOMException("Workspace entry superseded", "AbortError");
}

export function createWorkspaceSwitcher(deps: SwitchDeps): WorkspaceSwitcher {
  // 登录回跳时浏览器已在目标页。换票和连库不改 URL，只有手动切库才导航。
  let navigating: { slug: string; read: InitialWorkspaces } | undefined;
  async function exchangeAndEnter(target: WorkspaceListItem, current?: () => boolean, onConnected?: EnterWorkspaceInput["onConnected"]): Promise<SwitchResult> {
    assertCurrent(current);
    let switched: SwitchResponse;
    try {
      switched = await deps.requestSwitch(target.slug);
    } catch (error) {
      assertCurrent(current);
      if (error instanceof WorkspaceSelectionUnconfirmed) return { ok: false, reason: "result-unknown" };
      if (errorStatus(error) === 401) return { ok: false, reason: "refresh-failed" };
      if (errorStatus(error) === 403) return { ok: false, reason: "forbidden" };
      return {
        ok: false,
        reason: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }

    assertCurrent(current);
    // 后端已通过 confidential client 调 IdP /scope，返回带新 db/ac claims 的 access token。
    const newToken = deps.storeAccessToken(switched.accessToken, switched.expiresIn);
    if (!newToken) return { ok: false, reason: "refresh-failed" };

    // 用新 token 连新库，旧连接由 enterWorkspace → connectSurreal 关闭。
    await deps.enterWorkspace({
      rawToken: newToken,
      dbName: target.dbName,
      role: target.role,
      slug: target.slug,
      name: target.name,
      ...(current ? { current } : {}),
      ...(onConnected ? { onConnected } : {}),
    });
    assertCurrent(current);

    return { ok: true };
  }

  return {
    async loadWorkspaces() {
      const { workspaces, canCreate } = await deps.listWorkspaces();
      const token = deps.getToken();
      const entered = token && workspaces.find((ws) => tokenMatchesWorkspaceEntry(token, ws) && deps.isEntered(ws, token));
      return {
        workspaces,
        currentDbName: entered ? entered.dbName : null,
        canCreate,
      };
    },

    async switchWorkspace(slug, prepareList = false) {
      const { workspaces } = await deps.listWorkspaces();
      const target = workspaces.find((ws) => ws.slug === slug);
      // 不在权威列表里 = 无权访问，直接拒绝，不打后端。
      if (!target) return { ok: false, reason: "forbidden" };

      // 已经在目标 workspace：短路，避免无谓的 switch / 换 token / 重连。
      const cached = deps.getToken();
      if (cached && tokenMatchesWorkspaceEntry(cached, target)) {
        if (deps.isEntered(target, cached)) return { ok: true, noop: true };
        // A prior switch may have stored this ticket before its WSS handshake failed.
        // Retry the handshake; never report success until the target is usable.
        await deps.enterWorkspace({rawToken: cached, dbName: target.dbName, role: target.role, slug: target.slug, name: target.name});
        deps.navigate(`/w/${target.slug}`);
        return {ok: true};
      }

      // 直连已认证后，并行读取导航所需的权威列表与工作区写入状态。
      // 仅同一张票、同一次同步 popstate 可消费，失败时仍按原路径重新读取。
      let read: InitialWorkspaces | undefined;
      const result = await exchangeAndEnter(target, undefined, prepareList ? () => {
        read = readInitialWorkspaces(deps.getToken, () => deps.listWorkspaces());
      } : undefined);
      if (result.ok) {
        navigating = read && { slug, read };
        try { deps.navigate(`/w/${target.slug}`); }
        finally { navigating = undefined; }
      }
      return result;
    },

    takeNavigationList(slug) {
      if (navigating?.slug !== slug) return;
      const read = navigating.read;
      navigating = undefined;
      return read;
    },

    async bootstrapWorkspace(slug, initial, startup, onConnected, currentEntry) {
      assertCurrent(currentEntry);
      const startupSession = await startup?.(slug);
      assertCurrent(currentEntry);
      if (startupSession?.kind === "failed") {
        // membership-inactive 对引导流程是 forbidden 类终态：不重试、不换票。
        const reason = startupSession.reason === "membership-inactive" ? "forbidden" : startupSession.reason;
        return { ok: false, reason, noStartupReplay: true };
      }
      if (startupSession?.kind === "empty") {
        if (slug !== undefined) return { ok: false, reason: "forbidden" };
        return { ok: false, reason: "none", canCreate: startupSession.canCreate === true };
      }
      if (startupSession?.kind === "selected") {
        const { target, ticket } = startupSession;
        const current = deps.getToken();
        const token = ticket === null ? current : ticket?.accessToken;
        const caller = decodeJwtPayload(current);
        const selected = typeof token === "string" ? decodeJwtPayload(token) : null;
        if (!target || typeof target.slug !== "string" || typeof target.dbName !== "string"
          || typeof target.name !== "string" || (target.role !== "admin" && target.role !== "participant")
          || (slug !== undefined && target.slug !== slug) || typeof token !== "string" || !caller || !selected || selected.ns !== "main"
          || typeof caller.sub !== "string" || selected.sub !== caller.sub || selected.iss !== caller.iss
          || typeof selected.exp !== "number" || typeof caller.exp !== "number" || selected.exp > caller.exp
          || selected.exp <= Math.floor(Date.now() / 1000)
          || !Array.isArray(selected.RL) || selected.RL.length !== 1
          || !tokenMatchesWorkspaceEntry(token, target)) {
          return { ok: false, reason: "forbidden", noStartupReplay: true };
        }
        const ready = ticket === null ? token : deps.storeAccessToken(token, ticket.expiresIn);
        if (!ready) return { ok: false, reason: "refresh-failed" };
        try {
          await deps.enterWorkspace({ rawToken: ready, dbName: target.dbName, role: target.role, slug: target.slug, name: target.name, onConnected, ...(currentEntry ? { current: currentEntry } : {}) });
          assertCurrent(currentEntry);
        } catch (error) {
          assertCurrent(currentEntry);
          return { ok: false, reason: "error", noStartupReplay: true, category: workspaceEntryFailureCategory(error) };
        }
        return { ok: true, slug: target.slug };
      }
      let list: ListWorkspacesResponse;
      try {
        const prefetched = await initial?.();
        assertCurrent(currentEntry);
        list = prefetched ?? await deps.listWorkspaces();
      } catch (error) {
        noteWorkspaceEntryFailure(error, "selection");
        throw error;
      }
      assertCurrent(currentEntry);
      const { workspaces, canCreate } = list;
      // 空列表：不是错误，可能是新账号。canCreate 权威来自后端 Workspace Scope Module，
      // 让 UI 决定是引导创建还是提示联系管理员邀请。
      if (workspaces.length === 0) {
        return { ok: false, reason: "none", canCreate };
      }

      const currentDb = currentDbFromToken(deps.getToken());

      // 目标优先级：URL slug → token 当前 db 对应 → 首个 workspace。
      let target: WorkspaceListItem | undefined;
      if (slug) {
        target = workspaces.find((ws) => ws.slug === slug);
        if (!target) return { ok: false, reason: "forbidden" };
      } else {
        target =
          (currentDb ? workspaces.find((ws) => ws.dbName === currentDb) : undefined) ??
          workspaces[0];
      }

      // A preceding switch (including first trial creation) has already
      // entered the target before navigating. A verified ticket alone does
      // not suffice; reuse only the actual completed entry on this proxy.
      const token = deps.getToken();
      if (token && tokenMatchesWorkspaceEntry(token, target)) {
        if (deps.isEntered(target, token)) return { ok: true, slug: target.slug };
        await deps.enterWorkspace({
          rawToken: token,
          dbName: target.dbName,
          role: target.role,
          slug: target.slug,
          name: target.name,
          onConnected,
          ...(currentEntry ? { current: currentEntry } : {}),
        });
        assertCurrent(currentEntry);
        return { ok: true, slug: target.slug };
      }

      const result = await exchangeAndEnter(target, currentEntry);
      assertCurrent(currentEntry);
      if (result.ok) return { ok: true, slug: target.slug };
      return { ok: false, reason: result.reason, message: result.message,
        ...(result.reason === "error" ? { category: "selection" as const } : {}) };
    },
  };

}
