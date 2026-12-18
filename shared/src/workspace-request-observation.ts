// 只传固定枚举，无账号、URL、工作区、凭据、关联 ID 或原始时间戳。
export const WORKSPACE_END_PATH = "/api/rum/workspace-end";
export const WORKSPACE_PATHS = {
  startup: "/api/session/startup-workspace",
  switch: "/api/session/switch-workspace",
  list: "/api/session/workspaces",
} as const;
export type WorkspaceRoute = keyof typeof WORKSPACE_PATHS;
export function workspaceRoute(path: string, method: string): WorkspaceRoute | undefined {
  if (method === "POST" && path === WORKSPACE_PATHS.startup) return "startup";
  if (method === "POST" && path === WORKSPACE_PATHS.switch) return "switch";
  if (method === "GET" && path === WORKSPACE_PATHS.list) return "list";
}
export const END_REASONS = ["read_retry", "deadline", "superseded", "session_changed", "route_changed", "unmounted", "pagehide_pending", "caller_abort", "unknown"] as const;
export type EndReason = (typeof END_REASONS)[number];
export type EndPhase = "before_headers" | "after_headers";
export type WaitBand = "lt1" | "1to5" | "5to14" | "ge14";
const RT_BANDS = ["missing", "ambiguous", "hidden", "zero", "lt1", "1to5", "5to14", "ge14"] as const;
export type RtBand = (typeof RT_BANDS)[number];
export type WorkspaceEnd = { route: WorkspaceRoute; reason: EndReason; phase: EndPhase; wait: WaitBand; cn?: RtBand; rs?: RtBand };
export function waitBand(ms: number): WaitBand {
  return ms < 1000 ? "lt1" : ms < 5000 ? "1to5" : ms < 14000 ? "5to14" : "ge14";
}
export function isWorkspaceEnd(value: unknown): value is WorkspaceEnd {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 4 && !(keys.length === 6 && RT_BANDS.includes(obj.cn as RtBand) && RT_BANDS.includes(obj.rs as RtBand))) return false;
  return (obj.route === "startup" || obj.route === "switch" || obj.route === "list")
    && END_REASONS.some(reason => reason === obj.reason)
    && (obj.phase === "before_headers" || obj.phase === "after_headers")
    && (obj.wait === "lt1" || obj.wait === "1to5" || obj.wait === "5to14" || obj.wait === "ge14");
}
