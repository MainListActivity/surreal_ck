import { Hono, type MiddlewareHandler } from "hono";
import { getRootDatabaseSession } from "../db/root-connection";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { readHostedTranscriptionUsage } from "../meeting/hosted-transcription-quota";
import { requireOidc } from "../middleware/oidc";

export function createHostedTranscriptionUsageRoutes({
  requireUser = requireOidc, getDb = getRootDatabaseSession, now = () => new Date(),
}: {
  requireUser?: () => MiddlewareHandler<AppBindings>;
  getDb?: (database: string) => Promise<Parameters<typeof readHostedTranscriptionUsage>[0]>;
  now?: () => Date;
}) {
  return new Hono<AppBindings>().get("/api/workspaces/:slug/transcription-usage", requireUser(), async (c) => {
    c.header("Cache-Control", "private, no-store");
    const subject = c.var.user.subject;
    const system = await getDb("_system");
    const [database] = await system.query<[string | undefined]>(`
      SELECT VALUE db_name FROM ONLY user_workspace_index
      WHERE subject = $subject AND role INSIDE ["admin", "participant"] AND disabled_at = NONE
        AND workspace IN (SELECT VALUE id FROM workspace WHERE slug = $slug AND status = "active")
        AND db_name = workspace.db_name LIMIT 1;
    `, { subject, slug: c.req.param("slug") }).collect();
    const [member] = database && database !== "_system" ? await (await getDb(database)).query<[unknown]>(`
      SELECT VALUE id FROM ONLY user
      WHERE subject = $subject AND kind = "human" AND disabled_at = NONE LIMIT 1;
    `, { subject }).collect() : [];
    if (!database || !member) {
      throw new HttpError(404, "transcription-workspace-not-found", "工作区不存在或不可访问");
    }
    return c.json({ usage: await readHostedTranscriptionUsage(system, database, now()) });
  });
}
