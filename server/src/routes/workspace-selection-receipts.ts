import { scopeDatabaseRole } from "../workspaces/workspace-ticket-role";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";
import type { WorkspaceListItem } from "@surreal-ck/shared/dto";
import type { SessionUser } from "@surreal-ck/shared";
import { env } from "../env";
import type { AppBindings } from "../hono-types";
import { requireInternalHook } from "../middleware/internal-hook-auth";
import { requireOidc } from "../middleware/oidc";
import { verifyOidcToken } from "../oidc/verify";
import { createW5IdpReceiptAdapter, WORKSPACE_SCOPE_RECEIPT_V1 } from "../workspaces/w5-idp-receipt-adapter";
import {
  createWorkspaceSelectionReceipts, readSelectionAuthorityRequest, selectionReceiptTarget,
} from "../workspaces/workspace-selection-receipts";

type Driver = ReturnType<typeof createWorkspaceSelectionReceipts>;
type Idp = ReturnType<typeof createW5IdpReceiptAdapter>;
type Verify = (token: string) => Promise<SessionUser>;
const namespace = env.SURREAL_NS;
const prefix = "/api/session/workspace-selection-receipts/v1";
const proofPath = "/api/internal/idp/workspace-receipt-authority";

function noStore(c: { header(name: string, value: string): void }) {
  c.header("Cache-Control", "private, no-store");
  c.header("Pragma", "no-cache");
}
function noStoreBeforeAuth(): MiddlewareHandler<AppBindings> {
  return async (c, next) => { noStore(c); await next(); };
}
export function createWorkspaceSelectionReceiptRoutes(options: {
  driver?: Driver; idp?: Idp; verify?: Verify;
  requireUser?: () => MiddlewareHandler<AppBindings>;
  requireHook?: () => MiddlewareHandler;
  hosted?: boolean; now?: () => number;
} = {}) {
  const now = options.now ?? Date.now;
  const hosted = options.hosted ?? env.DEPLOYMENT_MODE !== "self-host";
  const driver = options.driver ?? createWorkspaceSelectionReceipts();
  const idp = options.idp ?? createW5IdpReceiptAdapter();
  const verify = options.verify ?? verifyOidcToken;
  const requireUser = options.requireUser ?? requireOidc;
  const requireHook = options.requireHook ?? requireInternalHook;

  return new Hono<AppBindings>()
    // Only this exact known path negotiates v1. A 404 on a legacy release has no effect.
    .get(prefix + "/status", noStoreBeforeAuth(), requireUser(), async c => {
      const rawKind = c.req.header("x-workspace-selection-kind");
      const slug = c.req.header("x-workspace-selection-slug");
      // Keep tenant workspace names/identifiers out of proxy URL logs.
      if (new URL(c.req.url).search || slug === undefined || (rawKind !== "startup" && rawKind !== "switch")) {
        return c.json({ protocol: WORKSPACE_SCOPE_RECEIPT_V1, allowed: false }, 400);
      }
      // Do not disclose an inaccessible workspace, or start any binding/issuance.
      const allowed = hosted && await idp.ready() && await driver.eligible(c.var.user, rawKind, slug);
      return c.json({ protocol: WORKSPACE_SCOPE_RECEIPT_V1, allowed }, 200);
    })
    .post(prefix + "/:kind", noStoreBeforeAuth(), requireUser(), bodyLimit({ maxSize: 512 }), async c => {
      const kind = c.req.param("kind");
      if (!hosted || (kind !== "startup" && kind !== "switch")) return c.notFound();
      if (new URL(c.req.url).search || c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        return c.json({ error: { code: "workspace-selection-receipt-invalid" } }, 400);
      }
      const target = selectionReceiptTarget.safeParse(await c.req.json().catch(() => null));
      if (!target.success) return c.json({ error: { code: "workspace-selection-receipt-invalid" } }, 400);
      if (!await idp.ready()) return c.json({ error: { code: "workspace-selection-result-unknown" } }, 503);

      const user = c.var.user;
      const outcome = await driver.prepare(user, kind, target.data);
      if (outcome.kind !== "first" && outcome.kind !== "replay") {
        if (outcome.kind === "rejected" || outcome.kind === "unsupported") return c.json({ error: { code: "workspace-selection-receipt-denied" } }, 403);
        return c.json({ error: { code: "workspace-selection-result-unknown" } }, 409);
      }
      const prior = outcome.receipt;
      if (!await driver.current(user, prior)) {
        return c.json({ error: { code: "workspace-selection-receipt-denied" } }, 403);
      }
      const targetRow: WorkspaceListItem = {
        slug: prior.slug, name: prior.name, dbName: prior.db_name, role: prior.role,
        lastSelectedAt: prior.last_selected_at ?? null,
      };
      const currentExp = user.raw.exp;
      if (typeof currentExp !== "number" || !Number.isSafeInteger(currentExp) || currentExp <= now() / 1_000) {
        return c.json({ error: { code: "oidc-expired" } }, 401);
      }
      if (!prior.ticket_required) {
        if (kind !== "startup") return c.json({ error: { code: "workspace-selection-result-unknown" } }, 409);
        c.header("X-Workspace-Scope-Receipt-Protocol", WORKSPACE_SCOPE_RECEIPT_V1);
        return c.json({ kind: "selected", target: targetRow, ticket: null }, 200);
      }

      const scope = { db: prior.db_name, ac: prior.role,
        ...(prior.authority.workspace_read_only === true ? { workspaceReadOnly: true as const } : {}) };
      const signed = await idp.exchange({
        subjectToken: user.rawToken, scope,
        idpOperationId: prior.operation_id, proof: target.data.proof, recoverOnly: outcome.kind === "replay",
      });
      if (signed.kind !== "issued") {
        if (signed.kind === "refused" && signed.status === 429) {
          return c.json({ error: { code: "workspace-selection-rate-limited" } }, 429);
        }
        return c.json({ error: { code: "workspace-selection-result-unknown" } }, 409);
      }
      const { accessToken } = signed;
      const verified = await verify(accessToken).catch(() => null);
      const claims = verified?.raw;
      if (!verified || !claims || verified.subject !== user.subject || claims.iss !== user.raw.iss
        || claims.ns !== namespace || claims.db !== prior.db_name || claims.ac !== prior.role
        || !Array.isArray(claims.RL) || claims.RL.length !== 1 || claims.RL[0] !== scopeDatabaseRole(scope)
        || typeof claims.exp !== "number" || !Number.isSafeInteger(claims.exp) || claims.exp > currentExp) {
        return c.json({ error: { code: "workspace-selection-result-unknown" } }, 409);
      }

      // A verified ticket is still not returned when authority changed while
      // IdP was isolated/restarted/signing. Re-examining never remints.
      if (!await driver.current(user, prior)) return c.json({ error: { code: "workspace-selection-receipt-denied" } }, 403);
      const expiresIn = Math.floor(claims.exp - now() / 1_000);
      if (expiresIn <= 0) return c.json({ error: { code: "workspace-selection-result-unknown" } }, 409);
      const ticket = { accessToken, expiresIn: Math.min(expiresIn, signed.expiresIn) };
      c.header("X-Workspace-Scope-Receipt-Protocol", WORKSPACE_SCOPE_RECEIPT_V1);
      return kind === "startup"
        ? c.json({ kind: "selected", target: targetRow, ticket }, 200)
        : c.json({ ok: true, ...ticket }, 200);
    })
    // Same credential and edge/origin route as the actual proof. The check
    // never accepts a member selector and never touches the receipt database.
    .get(proofPath, noStoreBeforeAuth(), requireHook(), c => {
      if (!hosted || new URL(c.req.url).search) return c.notFound();
      c.header("X-Workspace-Scope-Receipt-Protocol", WORKSPACE_SCOPE_RECEIPT_V1);
      return c.body(null, 204);
    })
    .post(proofPath, noStoreBeforeAuth(), requireHook(), bodyLimit({ maxSize: 512 }), async c => {
      if (!hosted || new URL(c.req.url).search) return c.notFound();
      const payload = readSelectionAuthorityRequest(await c.req.json().catch(() => null));
      if (!payload.success) return c.json({ error: "invalid_authority_request" }, 400);
      const revision = await driver.proof(payload.data);
      if (revision === null) return c.json({ error: "current_authority_unproved" }, 403);
      return c.json({ protocol: WORKSPACE_SCOPE_RECEIPT_V1,
        revision: typeof revision === "string" ? revision : revision.revision,
        ...(typeof revision !== "string" && revision.workspaceReadOnly === true ? { workspace_read_only: true } : {}),
      }, 200);
    });
}
