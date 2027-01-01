import type { EnterWorkspaceInput } from "./workspace-store";
import type { InitialWorkspaces } from "./initial-workspaces";
import type { InitialStartup } from "./startup-workspace";
import { api, OidcExpiredError, readWorkspaceList } from "./api";
import { requestWorkspaceSelectionReceipt, selectionUnconfirmedStatus, WorkspaceSelectionUnconfirmed, workspaceSelectionDeadline } from "./workspace-selection-receipt";
import { workspaceRequest } from "./workspace-read-request";
import { checkQuotaResponse } from "./quota/rejection";
import { invalidateRenewal, getToken, refresh, storeAccessToken } from "./auth";
import { createBrowserNavigate } from "./browser-navigate";
import { isEnteredWorkspace, enterWorkspace } from "./workspace-store.svelte";
import {
  createWorkspaceSwitcher,
  type BootstrapResult,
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
    return readWorkspaceList();
  },
  requestSwitch: async (workspaceSlug) => {
    await ensureFreshSession(); // OAuth redemption/refresh is never retried by this operation.
    const token = getToken();
    if (!token) throw new OidcExpiredError(401);
    const current = () => getToken() === token;
    const remaining = workspaceSelectionDeadline();
    const decode = async (res: Response, strict: boolean): Promise<SwitchResponse> => {
      if (res.status === 401) throw new OidcExpiredError(401);
      if (!res.ok) {
        const err = new Error(`switch-workspace failed: ${res.status}`) as Error & { status: number };
        err.status = res.status;
        throw err;
      }
      const value = await res.json() as SwitchResponse;
      if (strict && (!value || typeof value.accessToken !== "string" || !value.accessToken
        || (value.expiresIn !== null && typeof value.expiresIn !== "number"))) throw new Error("Invalid workspace selection response");
      return value;
    };
    const versioned = await requestWorkspaceSelectionReceipt({
      kind: "switch", slug: workspaceSlug, token, current, remaining,
      decode: async response => {
        if (selectionUnconfirmedStatus(response.status)) throw new WorkspaceSelectionUnconfirmed();
        return decode(await checkQuotaResponse(response), true);
      },
    });
    if (versioned.available) return versioned.value;
    return workspaceRequest({
      // The typed client already owns ordinary switch auth, metrics and
      // quota handling. Use it only before starting any v1 mutation.
      intent: "single-attempt", current, observe: () => ({ headers() {}, end() {}, finish() {} }),
      send: signal => api.api.session["switch-workspace"].$post({
        json: { workspaceSlug },
      }, { init: { signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" } }),
      read: response => decode(response, false),
    }, { firstMs: 5_000, totalMs: remaining() });
  },
  storeAccessToken,
  enterWorkspace,
  isEntered: isEnteredWorkspace,
  getToken,
  navigate: browserNavigate,
});

export const takeNavigationList = switcher.takeNavigationList;

export function loadWorkspaces(): Promise<LoadWorkspacesResult> {
  return switcher.loadWorkspaces();
}

export function switchWorkspace(slug: string, options?: { afterTrial: boolean }): Promise<SwitchResult> {
  invalidateRenewal();
  return switcher.switchWorkspace(slug, options?.afterTrial);
}

export function bootstrapWorkspace(slug?: string, initial?: InitialWorkspaces, startup?: InitialStartup, onConnected?: EnterWorkspaceInput["onConnected"], current?: () => boolean): Promise<BootstrapResult> {
  return switcher.bootstrapWorkspace(slug, initial, startup, onConnected, current);
}
