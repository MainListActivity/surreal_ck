import type { EnterWorkspaceInput } from "./workspace-store";
import type { InitialWorkspaces } from "./initial-workspaces";
import type { InitialStartup } from "./startup-workspace";
import { api, OidcExpiredError } from "./api";
import { invalidateRenewal, getToken, refresh, storeAccessToken } from "./auth";
import { createBrowserNavigate } from "./browser-navigate";
import { isEnteredWorkspace, enterWorkspace } from "./workspace-store.svelte";
import {
  createWorkspaceSwitcher,
  type BootstrapResult,
  type ListWorkspacesResponse,
  type LoadWorkspacesResult,
  type SwitchResponse,
  type SwitchResult,
} from "./switch-workspace";

/**
 * 把纯逻辑层 `createWorkspaceSwitcher` 绑定到模块级单例：
 * api client / OIDC refresh / 响应式 workspace store / token / URL。
 * 逻辑与编排在 `switch-workspace.ts`（单测覆盖），这里只接线。
 */
// pushState 必须补发 popstate 才会同步 App 路由（见 browser-navigate.ts）；
// 只写 URL 会让路由停在旧 slug+page，office 继续渲染旧库快照。
const browserNavigate = (url: string): void => {
  if (typeof window === "undefined") return;
  createBrowserNavigate(window)(url);
};

async function ensureFreshSession(): Promise<void> {
  const token = await refresh();
  if (!token) throw new OidcExpiredError(401);
}

const switcher = createWorkspaceSwitcher({
  listWorkspaces: async () => {
    await ensureFreshSession();
    const res = await api.api.session.workspaces.$get();
    if (!res.ok) throw new Error(`workspace list failed: ${res.status}`);
    return (await res.json()) as ListWorkspacesResponse;
  },
  requestSwitch: async (workspaceSlug) => {
    await ensureFreshSession();
    const res = await api.api.session["switch-workspace"].$post({
      json: { workspaceSlug },
    });
    if (!res.ok) {
      const err = new Error(`switch-workspace failed: ${res.status}`) as Error & { status: number };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as SwitchResponse;
  },
  storeAccessToken,
  enterWorkspace,
  isEntered: isEnteredWorkspace,
  getToken,
  navigate: browserNavigate,
});

export function loadWorkspaces(): Promise<LoadWorkspacesResult> {
  return switcher.loadWorkspaces();
}

export function switchWorkspace(slug: string): Promise<SwitchResult> {
  invalidateRenewal();
  return switcher.switchWorkspace(slug);
}

export function bootstrapWorkspace(slug?: string, initial?: InitialWorkspaces, startup?: InitialStartup, onConnected?: EnterWorkspaceInput["onConnected"]): Promise<BootstrapResult> {
  return switcher.bootstrapWorkspace(slug, initial, startup, onConnected);
}
