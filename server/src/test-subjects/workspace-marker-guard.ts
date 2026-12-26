import { dateTimeTimestamp } from "../db/surreal-values";

export type WorkspaceMarkerReview = {
  missingTestMarkerCount: number;
  unregisteredOwnerCount: number;
  unverifiableOriginCount: number;
};

type Marker = { test_origin?: unknown; test_expires_at?: unknown };
type Owner = { origin?: unknown };
const hasOrigin = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Count the full verified owner inventory, never its filtered display subset. Categories
 * may overlap; missing either marker (or an invalid date) counts the workspace once. */
export function reviewWorkspaceMarkers(workspaces: readonly Marker[], owners: readonly Owner[]): WorkspaceMarkerReview {
  const origin=owners.length===1?owners[0]?.origin:undefined;
  return {
    missingTestMarkerCount:workspaces.filter(w=>!hasOrigin(w.test_origin)||dateTimeTimestamp(w.test_expires_at)<=0).length,
    unregisteredOwnerCount:owners.length===1?0:workspaces.length,
    unverifiableOriginCount:owners.length===1?workspaces.filter(w=>hasOrigin(w.test_origin)&&(!hasOrigin(origin)||w.test_origin!==origin)).length:0,
  };
}

export function needsWorkspaceMarkerReview(review: WorkspaceMarkerReview): boolean {
  return Object.values(review).some(count=>count>0);
}

/** Predicate for the existing test-only transaction fences, using a verified $origin. */
export const workspaceMarkerUnverifiedSql = `test_origin=NONE OR string::trim(test_origin ?? '')='' OR test_expires_at=NONE OR test_origin!=$origin`;
