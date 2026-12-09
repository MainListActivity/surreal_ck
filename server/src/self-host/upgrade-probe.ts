import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UPGRADE_PROBE_DIRECTORY, upgradeId, upgradeProbe } from "@surreal-ck/shared/delivery-upgrade";
import { Hono } from "hono";
import { createCallerSession } from "../ai/caller-session";
import { env } from "../env";
import type { AppBindings } from "../hono-types";
import { requireOidc } from "../middleware/oidc";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { closeSurrealBounded, createServerSurreal } from "../db/surreal-close";

export function createUpgradeProbeRoutes(scope: WorkspaceScopeModule) {
  const routes = new Hono<AppBindings>();
  if (env.DEPLOYMENT_MODE !== "self-host") return routes;
  return routes.post("/api/self-host/upgrade-probe/:id", requireOidc(), async (c) => {
    const id = upgradeId.safeParse(c.req.param("id")).data;
    const challenge = join(UPGRADE_PROBE_DIRECTORY, "challenge.json");
    const read = async () => upgradeProbe.safeParse(await Bun.file(challenge).json().catch(() => undefined)).data;
    const proof = await read();
    const now = () => Math.floor(Date.now() / 1000);
    c.header("Cache-Control", "no-store");
    if (!id || proof?.id !== id || now() >= proof.expires) return c.notFound();
    const { raw, subject, email, rawToken } = c.var.user;
    if (typeof raw.iat !== "number" || raw.iat < proof.started || raw.ac !== "admin" || typeof raw.db !== "string"
      || !Array.isArray(raw.RL) || !raw.RL.includes("Owner")) return c.body(null, 403);
    const current = await scope.getDefaultScope({ subject, email });
    if (current.kind !== "scope" || current.scope.db !== raw.db || current.scope.ac !== "admin") return c.body(null, 403);
    // 用本次 IdP 签发的真人 JWT 建立数据库 admin 会话。只写本地回执。
    const db = createServerSurreal();
    try {
      await createCallerSession(rawToken, { newSurreal: () => db, logQueries: false });
    } catch {
      return c.body(null, 503);
    } finally {
      await closeSurrealBounded(db);
    }
    const latest = await read();
    if (latest?.id !== id || latest.started !== proof.started || now() >= proof.expires) return c.notFound();
    const file = join(UPGRADE_PROBE_DIRECTORY, "verified");
    const temporary = `${file}.${crypto.randomUUID()}`;
    try {
      await writeFile(temporary, `${id}\n`, { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    return c.body(null, 204);
  });
}
