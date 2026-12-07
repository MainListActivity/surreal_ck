import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import {
  OBSERVER_ACCESS_LOCKED,
  type ObserverIssuedLink, type ObserverRole, type ObserverSession, type ObserverSnapshot,
} from "@surreal-ck/shared/observer-portal";
import { getClaimsPortalPepper } from "../claims-portal/config";
import { FAIL_THRESHOLD, FAIL_WINDOW_MS, LOCK_MS } from "../claims-portal/constants";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { dateTimeTimestamp } from "../db/surreal-values";
import { HttpError } from "../http-error";
import { generateToken, safeTextEqual, signPayload } from "../secure-token";
import { projectObserverSnapshot } from "./publication";

export const OBSERVER_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const observerDenied = () => new HttpError(401, "observer-access-denied", "无法打开查看链接");

export class ObserverLockoutError extends HttpError {
  readonly retryAfterSeconds: number;

  constructor(lockedUntil: number, now: number) {
    super(429, OBSERVER_ACCESS_LOCKED, "尝试次数过多，访问已暂时锁定");
    this.retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil - now) / 1000));
  }
}

type ObserverDb = Pick<SurrealSession, "query">;
type TokenRow = {
  id: RecordId<"observer_access_token">;
  code_hash: string;
  status: "active" | "revoked";
  expires_at: DateTime;
  locked_until?: DateTime;
};
type IssueInput = { actor: string; label: string; role: ObserverRole; expires_at: string };
type LinkInput = { slug: string; token: string };

function portalKey(readPepper: () => string | null): string {
  const pepper = readPepper();
  if (!pepper) throw new HttpError(503, "observer-portal-unavailable", "查看门户暂不可用");
  return signPayload("observer-portal/v1", pepper);
}

function tokenHash(key: string, token: string): string {
  return signPayload(`link:${token}`, key);
}

function codeHash(key: string, hash: string, code: string): string {
  return signPayload(`code:${hash}:${code}`, key);
}

function sessionSignature(key: string, slug: string, dbName: string, hash: string, expiry: number): string {
  return signPayload(JSON.stringify(["session", slug, dbName, hash, expiry]), key);
}

type Bucket = { start: number; failures: number; pending: number; lockedUntil: number };

/** 进程内的来源和令牌预算也覆盖不存在的链接。存在的令牌另有库内原子限速。 */
class AttemptBudget {
  private readonly buckets = new Map<string, Bucket>();
  private nextSweep = 0;

  constructor(private readonly now: () => number) {}

  reserve(keys: readonly string[]): (success: boolean) => number {
    const at = this.now();
    if (at >= this.nextSweep) {
      for (const [key, bucket] of this.buckets) {
        if (!bucket.pending && at >= Math.max(bucket.start + FAIL_WINDOW_MS, bucket.lockedUntil)) this.buckets.delete(key);
      }
      this.nextSweep = at + 60_000;
    }
    const buckets = keys.map((key) => {
      let bucket = this.buckets.get(key);
      if (!bucket) {
        if (this.buckets.size >= 32_768) throw observerDenied();
        bucket = { start: at, pending: 0, failures: 0, lockedUntil: 0 };
        this.buckets.set(key, bucket);
      }
      if (bucket.lockedUntil > at) throw new ObserverLockoutError(bucket.lockedUntil, at);
      if (at >= bucket.start + FAIL_WINDOW_MS) {
        bucket.start = at;
        bucket.failures = 0;
      }
      if (bucket.failures + bucket.pending >= FAIL_THRESHOLD) throw observerDenied();
      return bucket;
    });
    for (const bucket of buckets) bucket.pending++;
    return (success) => {
      const at = this.now();
      for (const bucket of buckets) {
        bucket.pending--;
        if (!success && ++bucket.failures >= FAIL_THRESHOLD) bucket.lockedUntil = at + LOCK_MS;
      }
      return Math.max(0, ...buckets.map(bucket => bucket.lockedUntil));
    };
  }
}

type ObserverAccessOptions = {
  isWorkspaceReadOnly?: (database: string) => Promise<boolean>;
  resolveWorkspace: (slug: string) => Promise<{ dbName: string } | null>;
  getDb?: (name: string) => Promise<ObserverDb>;
  getPepper?: () => string | null;
  now?: () => number;
};

export class ObserverAccess {
  private readonly getDb: NonNullable<ObserverAccessOptions["getDb"]>;
  private readonly now: () => number;
  private readonly budget: AttemptBudget;

  constructor(private readonly options: ObserverAccessOptions) {
    this.getDb = options.getDb ?? getRootDatabaseSession;
    this.now = options.now ?? Date.now;
    this.budget = new AttemptBudget(this.now);
  }

  private key(): string {
    return portalKey(this.options.getPepper ?? getClaimsPortalPepper);
  }

  async issue(db: ObserverDb, input: IssueInput): Promise<ObserverIssuedLink> {
    const now = this.now();
    if (!(Date.parse(input.expires_at) > now)) {
      throw new HttpError(400, "observer-invalid-expiry", "到期时间必须晚于当前时间");
    }
    const key = this.key();
    const token = generateToken();
    const code = generateToken(9);
    const hash = tokenHash(key, token);
    const id = new RecordId("observer_access_token", crypto.randomUUID().replaceAll("-", ""));
    await retryAtomicConflict(() => db.query(`
      BEGIN TRANSACTION;
      CREATE $id CONTENT $data;
      CREATE observer_access_audit SET action = "issued", token_id = $id, occurred_at = $now, actor = $actor;
      COMMIT TRANSACTION;
      /* redact */
    `, {
      id, now: new DateTime(new Date(now)), actor: input.actor,
      data: {
        token_hash: hash, code_hash: codeHash(key, hash, code), label: input.label,
        role: input.role, status: "active", expires_at: new DateTime(input.expires_at),
      },
    }).collect());
    return { token, access_code: code };
  }

  async revoke(db: ObserverDb, tokenId: string, actor: string): Promise<void> {
    const id = new RecordId("observer_access_token", tokenId);
    await retryAtomicConflict(() => db.query(`
      BEGIN TRANSACTION;
      LET $revoked = UPDATE ONLY $id SET status = "revoked" WHERE status = "active" RETURN VALUE id;
      IF $revoked != NONE {
        CREATE observer_access_audit SET action = "revoked", token_id = $id, occurred_at = $now, actor = $actor;
      };
      COMMIT TRANSACTION;
      /* redact */
    `, { id, actor, now: new DateTime(new Date(this.now())) }).collect());
  }

  async open(input: LinkInput & { code: string; source: string }): Promise<ObserverSession> {
    const key = this.key();
    const hash = tokenHash(key, input.token);
    const finish = this.budget.reserve([`source:${signPayload(input.source, key)}`, `token:${hash}`]);
    let session: ObserverSession;
    try {
      const workspace = await this.options.resolveWorkspace(input.slug);
      const db = workspace ? await this.getDb(workspace.dbName) : undefined;
      const [row] = db ? await db.query<[TokenRow | undefined]>(`
        SELECT id, code_hash, status, expires_at, locked_until FROM ONLY observer_access_token WHERE token_hash = $hash LIMIT 1;
        /* redact */
      `, { hash }) : [];
      const validCode = safeTextEqual(codeHash(key, hash, input.code), row?.code_hash ?? signPayload("missing", key));
      const now = this.now();
      const tokenExpiry = dateTimeTimestamp(row?.expires_at);
      if (!workspace || !db || !row || row.status !== "active" || tokenExpiry <= now) {
        throw observerDenied();
      }
      const lockedUntil = dateTimeTimestamp(row.locked_until);
      if (lockedUntil > now) {
        // 进程重启后，只有持有正确访问码的一方才能区分持久锁与通用拒绝。
        if (validCode) throw new ObserverLockoutError(lockedUntil, now);
        throw observerDenied();
      }
      if (!validCode) {
        await this.recordFailure(db, row.id, now);
        throw observerDenied();
      }
      const expiry = Math.min(now + OBSERVER_SESSION_TTL_MS, tokenExpiry);
      const signature = sessionSignature(key, input.slug, workspace.dbName, hash, expiry);
      session = { session: `${expiry}.${signature}`, expires_at: expiry };
    } catch (error) {
      const lockedUntil = finish(false);
      const now = this.now();
      if (error instanceof HttpError && error.code === "observer-access-denied" && lockedUntil > now) {
        throw new ObserverLockoutError(lockedUntil, now);
      }
      throw error;
    }
    finish(true);
    return session;
  }

  private async recordFailure(db: ObserverDb, id: TokenRow["id"], now: number): Promise<void> {
    await retryAtomicConflict(() => db.query(`
      BEGIN TRANSACTION;
      LET $row = SELECT status, expires_at, locked_until, failure_count, failure_window_start FROM ONLY $id;
      IF $row.status = "active" AND $row.expires_at > $now AND ($row.locked_until = NONE OR $row.locked_until <= $now) {
        LET $in_window = $row.failure_window_start > $window_start;
        LET $count = IF $in_window { $row.failure_count + 1 } ELSE { 1 };
        UPDATE $id SET failure_count = $count,
          failure_window_start = IF $in_window { $row.failure_window_start } ELSE { $now },
          locked_until = IF $count >= $threshold { $lock_until } ELSE { NONE };
      };
      COMMIT TRANSACTION;
      /* redact */
    `, {
      id, threshold: FAIL_THRESHOLD, now: new DateTime(new Date(now)),
      window_start: new DateTime(new Date(now - FAIL_WINDOW_MS)),
      lock_until: new DateTime(new Date(now + LOCK_MS)),
    }).collect());
  }

  async read(input: LinkInput & { session: string }): Promise<ObserverSnapshot> {
    const match = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/u.exec(input.session);
    const expiry = Number(match?.[1]);
    if (!match || expiry <= this.now()) throw observerDenied();
    const key = this.key();
    const hash = tokenHash(key, input.token);
    const workspace = await this.options.resolveWorkspace(input.slug);
    if (!workspace || !safeTextEqual(match[2]!, sessionSignature(key, input.slug, workspace.dbName, hash, expiry))) {
      throw observerDenied();
    }
    const db = await this.getDb(workspace.dbName);
    const now = this.now();
    if (expiry <= now) throw observerDenied();
    const expiryAt = new DateTime(new Date(expiry));
    const [tokenRow, stored] = await db.query<[{ id: TokenRow["id"]; role: ObserverRole } | undefined, unknown]>(`
      SELECT id, role FROM ONLY observer_access_token WHERE token_hash = $hash AND status = "active"
        AND expires_at > $now AND expires_at >= $expiry LIMIT 1;
      SELECT VALUE body FROM ONLY observer_snapshot:published;
      /* redact */
    `, { hash, now: new DateTime(new Date(now)), expiry: expiryAt });
    if (!tokenRow) throw observerDenied();
    const snapshot = projectObserverSnapshot(tokenRow.role, stored);
    if (await this.options.isWorkspaceReadOnly?.(workspace.dbName)) return snapshot;

    const results = await retryAtomicConflict(() => {
      const visit = this.now();
      if (expiry <= visit) throw observerDenied();
      return db.query<unknown[]>(`
        BEGIN TRANSACTION;
        LET $visited = UPDATE ONLY $id SET
          last_access_at = IF last_access_at = NONE OR last_access_at < $now { $now } ELSE { last_access_at },
          access_count += 1 WHERE status = "active" AND expires_at > $now AND expires_at >= $expiry RETURN role;
        RETURN IF $visited != NONE {
          CREATE observer_access_audit SET action = "accessed", token_id = $id, occurred_at = $now, role = $visited.role;
          RETURN true;
        } ELSE { false };
        COMMIT TRANSACTION;
        /* redact */
      `, { id: tokenRow.id, now: new DateTime(new Date(visit)), expiry: expiryAt }).collect();
    });
    if (!results.includes(true)) throw observerDenied();
    return snapshot;
  }
}
