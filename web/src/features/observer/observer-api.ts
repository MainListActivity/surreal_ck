import { OBSERVER_ACCESS_LOCKED, observerCommonSnapshot, observerCourtSnapshot, type ObserverIssuedLink, type ObserverPublishResult, type ObserverRole, type ObserverSession } from "@surreal-ck/shared/observer-portal";
import type { DateTime } from "surrealdb";
import { apiUrl, authFetch } from "../../lib/api";
import type { SurrealConn } from "../../lib/surreal";

export class ObserverRequestError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly retryAfterSeconds?: number) {
    super(code ?? String(status));
  }
}

const publicPath = (slug: string) => `/api/observer-portal/${encodeURIComponent(slug)}` as const;
const adminPath = (slug: string) => `/api/workspaces/${encodeURIComponent(slug)}/observer-portal` as const;
const privateRequest = { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" } as const;

async function checked(response: Response) {
  if (response.ok) return response;
  const body = await response.json().catch(() => null) as {
    error?: { code?: string; details?: { retryAfterSeconds?: unknown } };
  } | null;
  const seconds = body?.error?.details?.retryAfterSeconds;
  throw new ObserverRequestError(response.status, body?.error?.code,
    typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined);
}

export function observerAccessError(cause: unknown): "denied" | "rateLimited" | "unavailable" | { retryMinutes: number } {
  if (!(cause instanceof ObserverRequestError)) return "unavailable";
  if (cause.status === 401) return "denied";
  if (cause.status !== 429) return "unavailable";
  if (cause.code === OBSERVER_ACCESS_LOCKED && cause.retryAfterSeconds !== undefined) {
    return { retryMinutes: Math.ceil(cause.retryAfterSeconds / 60) };
  }
  return "rateLimited";
}

export async function openObserverSession(slug: string, token: string, code: string, signal: AbortSignal): Promise<ObserverSession> {
  const response = await checked(await fetch(apiUrl(`${publicPath(slug)}/session`), {
    ...privateRequest, signal, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, access_code: code }),
  }));
  return response.json();
}

export async function readObserverSnapshot(slug: string, token: string, session: string, signal: AbortSignal) {
  const response = await checked(await fetch(apiUrl(`${publicPath(slug)}/snapshot`), {
    ...privateRequest, signal, headers: { authorization: `Bearer ${session}`, "x-observer-token": token },
  }));
  const value: unknown = await response.json();
  const court = observerCourtSnapshot.safeParse(value);
  return court.success ? court.data : observerCommonSnapshot.parse(value);
}

export async function issueObserverLink(slug: string, input: { label: string; role: ObserverRole; expires_at: string }): Promise<ObserverIssuedLink> {
  const response = await checked(await authFetch(`${adminPath(slug)}/tokens`, {
    ...privateRequest, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  }));
  return response.json();
}

export async function revokeObserverLink(slug: string, id: string): Promise<void> {
  await checked(await authFetch(`${adminPath(slug)}/tokens/${encodeURIComponent(id)}`, { ...privateRequest, method: "DELETE" }));
}

export async function publishObserverAggregate(slug: string): Promise<ObserverPublishResult> {
  const response = await checked(await authFetch(`${adminPath(slug)}/publish`, { ...privateRequest, method: "POST" }));
  return response.json();
}

export type ManagedObserverLink = {
  token_id: string;
  label: string;
  role: ObserverRole;
  expires_at: string;
  status: "active" | "revoked";
  last_access_at?: string;
  access_count: number;
};

export type ObserverAuditEvent = {
  token_id: string;
  action: "issued" | "revoked" | "accessed";
  occurred_at: string;
  actor?: string;
  role?: ObserverRole;
};

export async function listObserverLinks(db: SurrealConn): Promise<ManagedObserverLink[]> {
  const rows = await db.query<Omit<ManagedObserverLink, "expires_at" | "last_access_at"> & { expires_at: DateTime; last_access_at?: DateTime }>(`
    SELECT <string>record::id(id) AS token_id, label, role, status, expires_at, last_access_at, access_count
    FROM observer_access_token ORDER BY expires_at DESC; /* redact */
  `);
  return rows.map(({ expires_at, last_access_at, ...row }) => ({
    ...row, expires_at: expires_at.toISOString(), last_access_at: last_access_at?.toISOString(),
  }));
}

export async function listObserverAudit(db: SurrealConn, tokenId: string, offset: number, limit: number): Promise<ObserverAuditEvent[]> {
  const rows = await db.query<Omit<ObserverAuditEvent, "occurred_at"> & { occurred_at: DateTime }>(`
    SELECT id, <string>record::id(token_id) AS token_id, action, occurred_at, actor,
      role ?? token_id.role AS role FROM observer_access_audit
    WHERE token_id = type::record("observer_access_token", $tokenId) ORDER BY occurred_at DESC, id LIMIT $limit START $offset; /* redact */
  `, { tokenId, limit, offset });
  return rows.map(({ token_id, action, role, actor, occurred_at }) => ({
    token_id, action, role, occurred_at: occurred_at.toISOString(), ...(actor ? { actor } : {}),
  }));
}

export async function loadObserverGeneratedAt(db: SurrealConn): Promise<string | null> {
  const [value] = await db.query<{ generated_at?: string }>("SELECT body.generated_at AS generated_at FROM observer_snapshot:published;");
  return value?.generated_at ?? null;
}
