import { createHmac } from "node:crypto";
import type { Surreal } from "surrealdb";
import { closeSurrealBounded, createServerSurreal } from "../db/surreal-close";
import { env } from "../env";
import { getRootDatabaseSession } from "../db/root-connection";

export type ContentProjectionClient = Pick<Surreal, "query">;
type ProjectionSession = Pick<Surreal, "connect" | "signin" | "query" | "close">;
type ProjectionDependencies = {
  getRootDatabaseSession(database: string): Promise<{
    query(sql: string, bindings: { pass: string }): PromiseLike<unknown>;
  }>;
  createServerSurreal(): ProjectionSession;
};

let session: ProjectionSession | null = null;
let secret: string | null = null;
let signedAt = 0;
let renewing: Promise<void> | null = null;

/** The migration executor provisions the projection credential shared by overlapping origins. */
export async function initContentProjectionSession(
  { readinessOnly = false } = {},
  deps: ProjectionDependencies = { getRootDatabaseSession, createServerSurreal },
): Promise<void> {
  const publisherSecret = env.CONTENT_PUBLISHER_SECRET;
  if (!publisherSecret) throw new Error("CONTENT_PUBLISHER_SECRET is required for content projection");
  const pass = createHmac("sha256", publisherSecret).update("surreal-ck:content-projection-sync").digest("base64url");
  if (!readinessOnly) {
    const root = await deps.getRootDatabaseSession(env.CONTENT_DATABASE);
    await root.query(`
    INSERT INTO content_projection_identity { id: content_projection_identity:server, active: true }
      ON DUPLICATE KEY UPDATE active = true;
    INSERT INTO content_projection_credential { id: content_projection_credential:server, secret_hash: crypto::argon2::generate($pass) }
      ON DUPLICATE KEY UPDATE secret_hash = crypto::argon2::generate($pass);
    `, { pass });
  }
  const db = deps.createServerSurreal();
  try {
    await db.connect(env.SURREAL_URL, { reconnect: { attempts: 5, retryDelayMax: 60_000 } });
    await db.signin({ namespace: env.SURREAL_NS, database: env.CONTENT_DATABASE, access: "content_projection_sync", variables: { pass } });
    session = db; secret = pass; signedAt = Date.now();
  } catch {
    await closeSurrealBounded(db);
    throw new Error("content projection initialization failed");
  }
}

export async function getContentProjectionSession(): Promise<ContentProjectionClient> {
  const db = session;
  const pass = secret;
  if (!db || !pass) throw new Error("content projection unavailable");
  if (Date.now() - signedAt > 600_000) {
    renewing ??= db.signin({ namespace: env.SURREAL_NS, database: env.CONTENT_DATABASE, access: "content_projection_sync", variables: { pass } })
      .then(() => { signedAt = Date.now(); }).finally(() => { renewing = null; });
    await renewing;
  }
  return db;
}

export async function closeContentProjectionSession(): Promise<void> {
  const db = session; session = null; secret = null;
  if (db) await closeSurrealBounded(db);
}
