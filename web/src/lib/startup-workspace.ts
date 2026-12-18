import type { EndReason } from "@surreal-ck/shared/workspace-request-observation";
import { startupIntent, workspaceRequest } from "./workspace-read-request";
import { requestWorkspaceSelectionReceipt, selectionUnconfirmedStatus, WorkspaceSelectionUnconfirmed, workspaceSelectionDeadline } from "./workspace-selection-receipt";
import { observeWorkspaceRequest } from "./workspace-request-observation";
import type { WorkspaceListItem, WorkspaceStartupResponse } from "@surreal-ck/shared/dto";
import { apiUrl } from "./api-url";
import { sanitizeReturnTo } from "./auth-embed-protocol";
import { parseRoute } from "./route";

const startupPath = "/api/session/startup-workspace";
export type StartupOutcome =
  | WorkspaceStartupResponse
  | { kind: "failed"; reason: "forbidden" | "refresh-failed" | "error" | "membership-inactive" | "result-unknown" };
export type StartupHandoff = Exclude<StartupOutcome, { kind: "choices" }>;
export type InitialStartup = (slug?: string) => Promise<StartupHandoff | undefined>;
type StartupRequest = { workspaceSlug?: string; listOnly?: true; recheckSlug?: string };

/** 迁移到同文档的只有工作区正常落地路径；其余交回原浏览器导航。 */
export function startupDestination(returnTo: string, origin: string): { path: string; slug?: string } | null {
  if (sanitizeReturnTo(returnTo) !== returnTo) return null;
  try {
    const url = new URL(returnTo, origin);
    if (url.origin !== origin) return null;
    const route = parseRoute(url.pathname);
    if (route.kind === "home" && returnTo === "/") return { path: returnTo };
    if (route.kind === "workspace" || route.kind === "editor" || route.kind === "content-reader") {
      return { path: url.pathname + url.search + url.hash, slug: route.slug };
    }
  } catch {
    // 不接管前端路由解析不接受的旧链接。
  }
  return null;
}

function failed(reason: Extract<StartupOutcome, { kind: "failed" }>["reason"] = "error"): Extract<StartupOutcome, { kind: "failed" }> {
  return { kind: "failed", reason };
}

function isWorkspaceListItem(item: unknown): item is WorkspaceListItem {
  if (!item || typeof item !== "object") return false;
  const { slug, name, dbName, role, lastSelectedAt } = item as Partial<WorkspaceListItem>;
  return typeof slug === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(slug)
    && typeof name === "string" && typeof dbName === "string" && dbName.length > 0
    && (lastSelectedAt === null || typeof lastSelectedAt === "string")
    && (role === "admin" || role === "participant");
}

/** One verified callback generation. There is no shared cache or old-token fallback. */
export function createStartupSession(
  readToken: () => string | null,
  fetcher: typeof fetch = globalThis.fetch,
  observe = observeWorkspaceRequest,
) {
  const token = readToken();
  if (!token) return;
  const cancel = new AbortController();
  let cancelReason: EndReason = "caller_abort";
  let pending = false;
  const sameSession = () => readToken() === token;
  const current = () => !cancel.signal.aborted && sameSession();

  const request = async (body: StartupRequest): Promise<StartupOutcome | undefined> => {
    if (!current()) return failed("refresh-failed");
    if (pending) return failed();
    pending = true;
    const json = JSON.stringify(body);
    const remaining = workspaceSelectionDeadline();
    const decode = async (reply: Response, versioned: boolean): Promise<StartupOutcome | undefined> => {
      if (!current()) return failed("refresh-failed");
      if (reply.status === 401) return failed("refresh-failed");
      if (versioned && selectionUnconfirmedStatus(reply.status)) return failed("result-unknown");
      if (reply.status === 403 || (!versioned && reply.status === 409)) {
        const code = await reply.clone().json().then((body) => body?.error?.code).catch(() => undefined);
        if (code === "workspace-membership-inactive") return failed("membership-inactive");
        return failed("forbidden");
      }
      if (!versioned && reply.status === 404) return; // Old Origin only, before any versioned write.
      if (!reply.ok) return failed();
      const value = await reply.json() as WorkspaceStartupResponse;
      if (!current()) return failed("refresh-failed");
      if (value?.kind === "choices" && !versioned && body.workspaceSlug === undefined && Array.isArray(value.workspaces)
        && value.workspaces.every(isWorkspaceListItem)
        && (body.recheckSlug === undefined || value.workspaces.every(ws => ws.slug === body.recheckSlug)) && new Set(value.workspaces.map(ws => ws.slug)).size === value.workspaces.length) return value;
      if (value?.kind === "selected" && !body.listOnly && body.recheckSlug === undefined && isWorkspaceListItem(value.target)
        && (body.workspaceSlug === undefined || value.target.slug === body.workspaceSlug)
        && (value.ticket === null || (typeof value.ticket?.accessToken === "string"
          && (value.ticket.expiresIn === null || typeof value.ticket.expiresIn === "number")))) return value;
      if (value?.kind === "empty" && !versioned && !body.listOnly && body.recheckSlug === undefined && body.workspaceSlug === undefined && typeof value.canCreate === "boolean") return value;
      return failed();
    };
    try {
      if (body.workspaceSlug !== undefined && body.listOnly === undefined && body.recheckSlug === undefined) {
        const alternative = await requestWorkspaceSelectionReceipt({
          kind: "startup", slug: body.workspaceSlug, token, current, remaining, fetcher,
          signal: cancel.signal, decode: reply => decode(reply, true),
        });
        if (alternative.available) return alternative.value;
      }
      return await workspaceRequest({
        intent: startupIntent(json), current, signal: cancel.signal, cancelReason: () => cancelReason, observe: () => observe("startup"),
        send: signal => fetcher(apiUrl(startupPath), {
          method: "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", priority: "high",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: json, signal,
        }),
        read: reply => decode(reply, false),
      }, { firstMs: 5_000, totalMs: remaining() });
    } catch (error) {
      return current() ? failed(error instanceof WorkspaceSelectionUnconfirmed ? "result-unknown" : "error") : failed("refresh-failed");
    } finally {
      pending = false;
    }
  };

  return {
    current,
    request,
    cancel: (reason: "caller_abort" | "superseded" | "session_changed" | "route_changed" | "unmounted" = "caller_abort") => { cancelReason = reason; cancel.abort(); },
    /** Permit the verified result only on its original login and exact route. */
    handoff(outcome: StartupHandoff, expectedSlug: string | undefined, sameRoute: () => boolean): InitialStartup {
      let next: StartupHandoff | undefined = outcome;
      return async (slug) => {
        const result = next;
        next = undefined;
        return result && slug === expectedSlug && sameSession() && sameRoute() ? result : failed("refresh-failed");
      };
    },
  };
}
