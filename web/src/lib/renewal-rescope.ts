import { requestSignal, retryAfterMs, timedOut } from "./renewal-http";
/**
 * 静默续期原子重签（P0 工作区 scope 丢失修复）。
 *
 * 链路与顺序（缺一即失败、旧票不变）：
 *   锁定本标签目标库（调用方在续期发起时捕获，不是拿到候选票后才读）
 *   → 只读端点 /api/session/renew-scope 重签（不写 last_selected_at/membership）
 *   → 核对 sub/ns/db/ac/exp
 *   → 当前连接 authenticate 成功（引擎层面证明票可用）
 *   → 才返回 ok 由调用方提交全局会话
 *
 * 任何一步失败：候选票丢弃、旧票余期内继续用，不落地、不跳转。
 */

export type AtomicRescopeInput = {
  /** 续期换回的候选票（隔离——验证通过前绝不进会话存储）。 */
  candidateToken: string;
  /** 续期发起时锁定的目标库（本标签当前工作区）。 */
  lockedDbName: string;
  /** 连接目标命名空间。 */
  expectedNamespace: string;
  /** 当前用户 sub——重签票必须同属一人。 */
  expectedSubject: string;
  expectedAccess: "admin" | "participant";
  expectedIssuer: string;
  current(): boolean;
  signal?: AbortSignal;
  apiBase: string;
  /** 在当前连接上 authenticate（成功才证明票能用于本连接）。 */
  authenticateOnConnection: (token: string) => Promise<unknown>;
  fetchFn?: typeof fetch;
};

export type AtomicRescopeResult =
  | { kind: "ok"; accessToken: string; expiresIn: number | null }
  // rejected = 服务端明确拒绝（4xx）或票声明/引擎认证不过——确定态，长退避，不反复敲 IdP。
  | { kind: "failed" | "timeout" | "upstream" }
  | { kind: "rejected" }
  | { kind: "throttled"; retryMs: number };

export function workspaceClaims(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const binary = globalThis.atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return decoded && typeof decoded === "object" ? (decoded as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 候选票声明核对：sub/ns/db/ac/exp 全符才准进引擎。 */
export function validateRescopedClaims(
  token: string,
  expected: { subject: string; namespace: string; dbName: string; access: "admin" | "participant"; issuer: string },
): boolean {
  const claims = workspaceClaims(token);
  if (!claims) return false;
  if (claims.sub !== expected.subject) return false;
  if (claims.ns !== expected.namespace) return false;
  if (claims.db !== expected.dbName) return false;
  if (claims.iss !== expected.issuer || claims.ac !== expected.access) return false;
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return false;
  if (claims.exp * 1000 <= Date.now()) return false;
  return true;
}

export async function atomicRescopeRenewal(input: AtomicRescopeInput): Promise<AtomicRescopeResult> {
  if (!input.current()) return { kind: "failed" };
  const fetcher = input.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetcher(`${input.apiBase}/api/session/renew-scope`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.candidateToken}`,
      },
      body: JSON.stringify({ dbName: input.lockedDbName }),
      cache: "no-store",
      signal: requestSignal(input.signal, 10_000),
    });
  } catch (error) {
    return { kind: timedOut(error) ? "timeout" : "failed" };
  }
  // 4xx 是服务端确定性拒绝（撤权/撤登记/非成员）——与 5xx/网络抖动分开。
  if (response.status === 429) return { kind: "throttled", retryMs: retryAfterMs(response.headers.get("Retry-After")) };
  if (response.status >= 500) return {kind:"upstream"};
  if (!response.ok) return { kind: [400, 401, 403, 404, 409, 422].includes(response.status) ? "rejected" : "failed" };

  let body: { accessToken?: unknown; expiresIn?: unknown };
  try {
    body = await response.json() as typeof body;
  } catch {
    return { kind: "failed" };
  }
  if (typeof body.accessToken !== "string" || body.accessToken.length === 0) return { kind: "failed" };

  // 声明核对：任何不符即弃票——不送引擎、不落会话。
  if (!validateRescopedClaims(body.accessToken, {
    subject: input.expectedSubject, access: input.expectedAccess, issuer: input.expectedIssuer,
    namespace: input.expectedNamespace,
    dbName: input.lockedDbName,
  })) {
    return { kind: "rejected" };
  }

  // 在当前连接上 authenticate：引擎层面证明票可用后才算成功。
  try {
    if (!input.current()) return { kind: "failed" };
    await input.authenticateOnConnection(body.accessToken);
  } catch {
    return { kind: "failed" };
  }

  return {
    kind: "ok",
    accessToken: body.accessToken,
    expiresIn: typeof body.expiresIn === "number" && Number.isFinite(body.expiresIn) ? body.expiresIn : null,
  };
}
