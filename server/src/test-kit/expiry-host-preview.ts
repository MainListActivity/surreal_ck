import { CborCodec } from "surrealdb";
import type { Queryable } from "../test-subjects/store";
import { parseExpiryHolds, previewExpiry, type ExpiryDeps } from "./expiry-plan";

const WORKSPACE_DB = /^ws_[a-zA-Z0-9_]+$/u;
const IDP_READ = /^\/admin\/tenants(?:\/[a-z0-9_-]+\/users\/[a-z0-9_-]+\/test-kit-expiry)?$/iu;
const WRITE_SQL = /\b(?:ALTER|BEGIN|BRANCH|CANCEL|COMMIT|CREATE|DEFINE|DELETE|DROP|INSERT|KILL|LIVE|REBUILD|RELATE|REMOVE|UPDATE|UPSERT|USE|SLEEP)\b/iu;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

type Blocked = "invalid_args" | "expiry_not_off" | "hold_policy_changed"
  | "unsafe_sql" | "unsafe_db" | "unsafe_idp" | "rpc_unavailable" | "unexpected_rpc_result"
  | "run_as_service_user";

export class HostPreviewBlocked extends Error {
  constructor(readonly code: Blocked) { super(code); }
}

/** One operator invocation, not a deploy flag. Do not change or augment the reviewed five slugs. */
export function hostPreviewHolds(argv: readonly string[], mode?: string, configuredSlugs?: string) {
  if (mode !== undefined && mode !== "" && mode !== "off") throw new HostPreviewBlocked("expiry_not_off");
  if (argv.length !== 2 || argv[0] !== "--protected-slugs" || !argv[1] || argv[1].length > 512)
    throw new HostPreviewBlocked("invalid_args");
  const entries = argv[1].split(",");
  if (entries.length !== 5 || entries.some((s) => !/^qa-[a-z0-9-]{1,80}$/u.test(s)))
    throw new HostPreviewBlocked("invalid_args");
  const requested = parseExpiryHolds(argv[1]);
  if (requested.length !== 5) throw new HostPreviewBlocked("invalid_args");
  let effective: string[];
  try { effective = parseExpiryHolds([configuredSlugs, argv[1]].filter(Boolean).join(",")); }
  catch { throw new HostPreviewBlocked("hold_policy_changed"); }
  if (effective.length !== requested.length) throw new HostPreviewBlocked("hold_policy_changed");
  return effective;
}

// Only internal, fixed planner/credential-store reads reach this adapter; all values use CBOR bindings.
// This extra guard refuses even an accidentally added mutation, multi-statement query, user function or remote call.
export function checkHostPreviewSql(sql: string) {
  const one = sql.trim().replace(/;$/u, "");
  if (!/^(?:SELECT\s|RETURN\s+IF\s)/iu.test(one) || /;|--|\/\*|\/\//u.test(one) || WRITE_SQL.test(one)
      || [...one.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*::/gu)]
        .some(([, prefix]) => !["array", "string"].includes(prefix!.toLowerCase()))) {
    throw new HostPreviewBlocked("unsafe_sql");
  }
}

type RpcOptions = {
  username: string;
  password: string;
  signal: AbortSignal;
  /** Injection for a disposable local fork; the production CLI uses the fixed loopback gateway. */
  url?: string;
  fetcher?: Fetch;
};

export function hostPreviewReadRpc(opts: RpcOptions) {
  const url = new URL(opts.url ?? "http://127.0.0.1:8000/rpc");
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/rpc"
      || url.username || url.password || url.search || url.hash || !opts.username || !opts.password
      || opts.username.includes(":")) {
    throw new HostPreviewBlocked("unsafe_db");
  }
  const auth = "Basic " + Buffer.from(`${opts.username}:${opts.password}`).toString("base64");
  const codec = new CborCodec({ version: 1 });
  return (database: string): Queryable => {
    if (database !== "_system" && !WORKSPACE_DB.test(database)) throw new HostPreviewBlocked("unsafe_db");
    return { async query(sql, variables = {}) {
      checkHostPreviewSql(sql);
      const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(12_000)]);
      // HTTP scope is per request. Do not call RPC USE: root USE can create a missing DB on the fork.
      const resp = await (opts.fetcher ?? fetch)(url.href, {
        method: "POST",
        headers: {
          "content-type": "application/cbor",
          accept: "application/cbor",
          authorization: auth,
          "surreal-ns": "main",
          "surreal-db": database,
        },
        body: Uint8Array.from(codec.encode({ id: 1, method: "query", params: [sql, variables] })).buffer,
        signal,
        redirect: "error",
      });
      if (!resp.ok || resp.headers.get("content-type")?.split(";")[0] !== "application/cbor") {
        await resp.body?.cancel();
        throw new HostPreviewBlocked("rpc_unavailable");
      }
      const payload = await resp.arrayBuffer();
      if (payload.byteLength > 2_000_000) throw new HostPreviewBlocked("unexpected_rpc_result");
      const reply = codec.decode<{ id?: unknown; result?: Array<{ status: string; result: unknown }> }>(new Uint8Array(payload));
      if (reply.id !== 1 || !Array.isArray(reply.result) || reply.result.length !== 1
          || reply.result[0]?.status !== "OK") throw new HostPreviewBlocked("unexpected_rpc_result");
      return [reply.result[0].result];
    } };
  };
}

export function hostPreviewIdpFetch(base: URL, budget: AbortSignal, fetcher: Fetch = fetch): Fetch {
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash || base.pathname !== "/")
    throw new HostPreviewBlocked("unsafe_idp");
  return async (target, init) => {
    const url = new URL(target);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.origin !== base.origin || !IDP_READ.test(url.pathname) || url.search || url.hash
        || url.username || url.password || method !== "GET" || init?.body != null) {
      throw new HostPreviewBlocked("unsafe_idp");
    }
    return fetcher(url.href, { ...init, method: "GET", redirect: "error",
      signal: AbortSignal.any([budget, AbortSignal.timeout(12_000), ...(init?.signal ? [init.signal] : [])]) });
  };
}

/** Same planner, output contract and protection fingerprint as the human operating console. */
export function runHostExpiryPreview(d: Omit<ExpiryDeps, "idp">, readIdp: (subject: string) => Promise<boolean>) {
  return previewExpiry({ ...d, idp: (subject, write) => {
    if (write) throw new HostPreviewBlocked("unsafe_idp");
    return readIdp(subject);
  } });
}
