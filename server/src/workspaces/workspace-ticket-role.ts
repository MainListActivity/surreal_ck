import { env } from "../env";
import type { SurrealTokenScope } from "./workspace-scope";

export function viewerPolicyEnabled(slug: unknown): boolean {
  return env.DEPLOYMENT_MODE === "saas" && env.EXPIRED_WORKSPACE_VIEWER === "on"
    && typeof slug === "string"
    && (!env.EXPIRED_WORKSPACE_VIEWER_SLUGS || env.EXPIRED_WORKSPACE_VIEWER_SLUGS.split(",").includes(slug));
}

export function scopeDatabaseRole(scope: SurrealTokenScope): "Owner" | "Viewer" | "Editor" {
  return scope.ac === "participant" ? "Editor" : scope.workspaceReadOnly === true ? "Viewer" : "Owner";
}

// Used by both ordinary issuance and the transactional receipt path. The
// existing write-state function is authoritative. An unknown decision never
// supplies a new ticket; an authenticated prior session remains unchanged.
export function workspaceViewerDecisionSql(workspace: string, snapshot: string, runtime: string, now: string, enabled: string): string {
  return `
    LET $viewerState = IF ${enabled} { fn::hosted_workspace_write_state(${workspace}) } ELSE { NONE };
    LET $viewerHealthy = IF ${enabled} {
      ${snapshot}.status = "active" AND ${snapshot}.desired_entitlement != NONE
      AND ${snapshot}.desired_entitlement = ${snapshot}.applied_entitlement
      AND ${snapshot}.desired_quota_projection != NONE
      AND ${snapshot}.desired_quota_projection = ${snapshot}.applied_quota_projection
      AND array::len(${runtime}) = 1 AND ${runtime}[0].ledger_state = "ready"
      AND ${runtime}[0].usage_trusted = true AND ${runtime}[0].last_native_audit_at != NONE
      AND ${runtime}[0].last_native_audit_at >= ${now} - 1d
    } ELSE { false };
    -- 升级暂停与到期开关无关：有标记就只给只读。
    LET $viewerRole = IF ${enabled} AND ${snapshot}.upgrade_hold != NONE { "Viewer" } ELSE IF $viewerHealthy {
      IF $viewerState.read_only = true { "Viewer" }
      ELSE IF $viewerState.read_only = false AND ${runtime}[0].service_mode INSIDE ["standard", "grace"]
        AND ${snapshot}.applied_entitlement.service_mode INSIDE ["standard", "grace"] { "Owner" }
      ELSE { NONE }
    } ELSE { NONE };
  `;
}
