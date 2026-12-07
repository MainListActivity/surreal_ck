import type { OfficeDdlIntent } from "@surreal-ck/shared/office-ddl-execution";
import { authFetch } from "./api";

export { readOfficeDdl, type OfficeDdlIntent } from "@surreal-ck/shared/office-ddl-execution";

export async function executeOfficeDdl(slug: string, id: string, decision: "approve" | "reject" | "reconcile"): Promise<OfficeDdlIntent> {
  const response = await authFetch(`/api/workspaces/${encodeURIComponent(slug)}/office/ddl/${encodeURIComponent(id)}/${decision}`, { method: "POST" });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
  }
  return await response.json() as OfficeDdlIntent;
}
