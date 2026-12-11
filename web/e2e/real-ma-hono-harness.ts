/**
 * 真实 ma_hono 静默续期端到端 harness（dot 复核：不许假 IdP）。
 * 用 bun 运行：加载相邻仓库 ma_hono 的真实 createApp（内存仓储 + 真实 RS256 签名钥），
 * 会话解析复制 index.ts 生产装配（cookie → browserSessionRepository → 用户 active 检查）。
 * 同进程同时扮演父页宿主与令牌代理（代理注入 client_secret、剥离 refresh_token——
 * 与 surreal_ck 生产代理同语义）。
 *
 * 用法: bun real-ma-hono-harness.ts <port>
 * 控制面: /__harness/health /__harness/grant-session /__harness/state
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const MA_HONO = process.env.MA_HONO_REPO ?? new URL("../../../ma_hono", import.meta.url).pathname;
const { createApp } = await import(`${MA_HONO}/src/app/app.ts`);
const { MemoryClientRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-client-repository.ts`);
const { MemoryUserRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-user-repository.ts`);
const { MemoryTenantRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-tenant-repository.ts`);
const { MemoryAuthorizationCodeRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-authorization-code-repository.ts`);
const { MemoryRefreshTokenRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-refresh-token-repository.ts`);
const { MemoryUserSessionRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-user-session-repository.ts`);
const { MemoryAuditRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-audit-repository.ts`);
const { MemoryLoginChallengeRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-login-challenge-repository.ts`);
const { MemoryTotpRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-totp-repository.ts`);
const { MemoryMfaPasskeyChallengeRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-mfa-passkey-challenge-repository.ts`);
const { MemoryAccessTokenClaimsRepository } = await import(`${MA_HONO}/src/adapters/db/memory/memory-access-token-claims-repository.ts`);
const { generateKeyPair, exportJWK } = await import("jose");

const PORT = Number(process.argv[2] ?? 18771);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TENANT_SLUG = "ck";
const ISSUER = `${ORIGIN}/t/${TENANT_SLUG}`;
const CLIENT_ID = "web-test-client";
const CLIENT_SECRET = "web-test-secret";
const USER_ID = "user_browser_1";
const REDIRECT_URI = `${ORIGIN}/silent-callback.html`;
// 双工作区（P0 回归）：默认 ≠ 当前——hook 给默认 scope，switch 给当前 scope。
const DEFAULT_WS_DB = "ws-default-db";
const CURRENT_WS_DB = "ws-current-db";
const WS_AC = "admin";

// ---- 真实签名钥（RS256） ----
const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
const privateJwk = await exportJWK(privateKey);
const publicJwk = await exportJWK(publicKey);
const material = {
  key: {
    id: "key_ck", tenantId: "tenant_ck", kid: "kid-ck", alg: "RS256", kty: "RSA", status: "active",
    publicJwk: { ...publicJwk, alg: "RS256", kid: "kid-ck", use: "sig" },
  },
  privateJwk: { ...privateJwk, alg: "RS256", kid: "kid-ck" },
};
const signer = {
  async ensureActiveSigningKeyMaterial() { return material; },
  async loadActiveSigningKeyMaterial() { return material; },
};

// ---- 仓储与种子 ----
const tenantRepository = new MemoryTenantRepository([{
  id: "tenant_ck",
  slug: TENANT_SLUG,
  displayName: "ck",
  status: "active",
  issuers: [{
    id: "issuer_ck",
    issuerType: "platform_path",
    issuerUrl: ISSUER,
    domain: null,
    isPrimary: true,
    verificationStatus: "verified",
  }],
}]);

const { sha256Base64Url } = await import(`${MA_HONO}/src/lib/hash.ts`);

const webClient = {
  id: "record_web_test",
  tenantId: "tenant_ck",
  clientId: CLIENT_ID,
  clientName: "web test",
  applicationType: "web",
  grantTypes: ["authorization_code"],
  redirectUris: [REDIRECT_URI, `${ORIGIN}/auth/callback`],
  responseTypes: ["code"],
  tokenEndpointAuthMethod: "client_secret_basic",
  clientSecretHash: await sha256Base64Url(CLIENT_SECRET),
  trustLevel: "first_party_trusted",
  consentPolicy: "skip",
  clientProfile: "web",
  accessTokenAudience: null,
  // 生产同形：hook 供默认工作区 scope（surreal_ck default-scope hook 的替身）。
  claimHookUrl: `${ORIGIN}/__harness/default-scope-hook`,
  claimHookAuthHeaderName: null,
  claimHookAuthHeaderValue: null,
};

// hook 自定义 claim 定义（db/ac 走 hook 的同名字段——与生产客户端登记一致）
const accessTokenClaimsRepository = new MemoryAccessTokenClaimsRepository();
await accessTokenClaimsRepository.createMany([
  {
    id: "claim_db", clientId: "record_web_test", tenantId: "tenant_ck",
    claimName: "db", sourceType: "hook", userField: null, hookField: "db",
    fixedValue: null, valueType: "string", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  },
  {
    id: "claim_ac", clientId: "record_web_test", tenantId: "tenant_ck",
    claimName: "ac", sourceType: "hook", userField: null, hookField: "ac",
    fixedValue: null, valueType: "string", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  },
]);

const clientRepository = new MemoryClientRepository([webClient]);
const nowIso = new Date().toISOString();
const userRepository = new MemoryUserRepository({
  users: [{
    id: USER_ID,
    tenantId: "tenant_ck",
    email: "browser@example.test",
    emailVerified: true,
    username: null,
    displayName: "Browser User",
    status: "active",
    expiresAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  }],
});
const browserSessionRepository = new MemoryUserSessionRepository();

// 统计（供断言授权/换票命中次数）
const counters = { authorize: 0, token: 0, tokenRefreshless: 0 };

const getCookieValue = (header: string | undefined, name: string): string | null => {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
};

const SESSION_COOKIE = "user_session";

const app = createApp({
  accessTokenClaimsRepository,
  auditRepository: new MemoryAuditRepository(),
  authorizationCodeRepository: new MemoryAuthorizationCodeRepository(),
  browserSessionRepository,
  clientRepository,
  userRepository,
  refreshTokenRepository: new MemoryRefreshTokenRepository(),
  adminBootstrapPasswordHash: "",
  adminWhitelist: [],
  loginChallengeRepository: new MemoryLoginChallengeRepository(),
  managementApiToken: "",
  oidcHost: "127.0.0.1",
  authDomain: "127.0.0.1",
  signer,
  tenantRepository,
  totpRepository: new MemoryTotpRepository(),
  mfaPasskeyChallengeRepository: new MemoryMfaPasskeyChallengeRepository(),
  totpEncryptionKey: new Uint8Array(32).fill(0),
  frameAncestors: ORIGIN,
  // 会话解析：复制 ma_hono index.ts 生产装配（cookie→会话行→用户 active 核验）
  authorizeSessionResolver: async (context: { req: { header: (n: string) => string | undefined } }) => {
    const sessionToken = getCookieValue(context.req.header("cookie"), SESSION_COOKIE);
    if (sessionToken === null || sessionToken.length === 0) return null;
    const tokenHash = await sha256Base64Url(sessionToken);
    const session = await browserSessionRepository.findByTokenHash(tokenHash);
    if (session === null) return null;
    if (new Date(session.expiresAt).getTime() <= Date.now()) return null;
    let sessionUser: { status: string; expiresAt?: string | null } | null = null;
    try {
      sessionUser = await userRepository.findUserById(session.tenantId, session.userId);
    } catch {
      sessionUser = null;
    }
    if (sessionUser === null || sessionUser.status !== "active"
      || (sessionUser.expiresAt != null && Date.parse(sessionUser.expiresAt) <= Date.now())) {
      return null;
    }
    return { tenantId: session.tenantId, userId: session.userId };
  },
});

const parentPage = () => `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">
import { silentRenewal } from "/silent-renew.js";
import { rescopeRenewedToken } from "/renewal-rescope.js";
window.renewalResult = undefined;
window.runRenewal = async () => {
  try {
    window.renewalResult = await silentRenewal({
      issuer: "${ISSUER}",
      clientId: "${CLIENT_ID}",
      audience: "aud-test",
      redirectUri: "${REDIRECT_URI}",
      tokenEndpoint: "${ORIGIN}/api/auth/token",
      expectedSubject: "${USER_ID}",
      timeoutMs: 4000,
    });
  } catch (error) {
    window.renewalResult = { kind: "harness_exception", reason: String(error) };
  }
  return window.renewalResult;
};
// P0 回归：续期 + 重签全链——rescope 用与生产 workspace-store 完全相同的模块。
window.runRenewalWithRescope = async (dbName) => {
  const outcome = await window.runRenewal();
  if (outcome?.kind !== "renewed") return { outcome };
  const rescope = await rescopeRenewedToken({
    rawAccessToken: outcome.accessToken,
    dbName,
    apiBase: "${ORIGIN}",
  });
  return { outcome, rescope };
};
</script>
</body></html>`;

const bundle = readFileSync("/tmp/sr-build/silent-renew.js", "utf8");
const rescopeBundle = readFileSync("/tmp/sr-build/renewal-rescope.js", "utf8");
const callbackHtml = readFileSync(new URL("../public/silent-callback.html", import.meta.url).pathname, "utf8");

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", ORIGIN);

  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" }).end(parentPage());
    return;
  }
  if (url.pathname === "/silent-renew.js") {
    res.writeHead(200, { "content-type": "text/javascript" }).end(bundle);
    return;
  }
  if (url.pathname === "/renewal-rescope.js") {
    res.writeHead(200, { "content-type": "text/javascript" }).end(rescopeBundle);
    return;
  }
  if (url.pathname === "/silent-callback.html") {
    res.writeHead(200, {
      "content-type": "text/html",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    }).end(callbackHtml);
    return;
  }
  if (url.pathname === "/__harness/health") {
    res.writeHead(200).end("ok");
    return;
  }
  if (url.pathname === "/__harness/grant-session") {
    // 造一条真实 browser session 行（与生产登录落库同形），返回 cookie 值
    const token = `session-${Math.random().toString(36).slice(2)}`;
    const tokenHash = await sha256Base64Url(token);
    await browserSessionRepository.create({
      id: `bsession_${Math.random().toString(36).slice(2)}`,
      tenantId: "tenant_ck",
      userId: USER_ID,
      tokenHash,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      createdAt: new Date().toISOString(),
    });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token, cookieName: SESSION_COOKIE }));
    return;
  }
  if (url.pathname === "/__harness/state") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(counters));
    return;
  }

  // default-scope hook 替身：与 surreal_ck /api/internal/idp/default-scope 同语义——
  // 不问当前工作区，永远给默认工作区 scope。这正是续期票 scope 错误的根因。
  if (url.pathname === "/__harness/default-scope-hook") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      db: DEFAULT_WS_DB,
      ac: WS_AC,
      can_create_workspace: false,
    }));
    return;
  }

  // switch-workspace 替身：surreal_ck 后端端点的最小同构——不重写 membership、
  // 用真实 ma_hono /scope 铸票（签名/核验全真），claims 直指请求的工作区。
  if (url.pathname === "/api/session/switch-workspace" && req.method === "POST") {
    const bodyText = await new Promise<string>((resolve) => {
      let data = "";
      req.on("data", (c) => { data += c; });
      req.on("end", () => resolve(data));
    });
    const parsed = JSON.parse(bodyText || "{}") as { dbName?: string };
    const dbName = typeof parsed.dbName === "string" ? parsed.dbName : "";
    const subjectToken = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!dbName || !subjectToken) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad-request" }));
      return;
    }
    const scopeResponse = await app.request(`${ISSUER}/scope`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`,
      },
      body: JSON.stringify({
        subject_token: subjectToken,
        claims: { db: dbName, ac: WS_AC },
      }),
    });
    const scopeJson = await scopeResponse.json() as Record<string, unknown>;
    res.writeHead(scopeResponse.status, { "content-type": "application/json" }).end(JSON.stringify({
      ok: scopeResponse.ok,
      accessToken: scopeJson.access_token,
      expiresIn: scopeJson.expires_in,
    }));
    return;
  }

  // 令牌代理（与 surreal_ck 生产代理同语义）：
  // 注入 client_secret_basic 认证、转发上游、剥离 refresh_token 后再回浏览器。
  if (url.pathname === "/api/auth/token" && req.method === "POST") {
    counters.token += 1;
    const body = await new Promise<string>((resolve) => {
      let data = "";
      req.on("data", (c) => { data += c; });
      req.on("end", () => resolve(data));
    });
    const params = new URLSearchParams(body);
    // 与生产代理一致：client_secret_basic 走 Authorization 头，body 不重复 client_id
    // （ma_hono 对 basic+body 双凭证并存判 invalid_client）。
    params.delete("client_id");
    params.delete("client_secret");
    const upstream = await app.request(`${ISSUER}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`,
      },
      body: params.toString(),
    });
    const json = await upstream.json() as Record<string, unknown>;
    if ("refresh_token" in json) counters.tokenRefreshless += 1; // 上游确实签发（证明剥离发生在代理而非 IdP）
    const { refresh_token: _stripped, ...strippedJson } = json;
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(JSON.stringify(strippedJson));
    return;
  }

  // 其余路径（/t/ck/authorize 等）直转真实 ma_hono 应用
  if (url.pathname.includes("/authorize")) counters.authorize += 1;
  const bodyChunks: Buffer[] = [];
  for await (const chunk of req) bodyChunks.push(chunk as Buffer);
  const response = await app.request(`${ORIGIN}${url.pathname}${url.search}`, {
    method: req.method ?? "GET",
    headers: {
      cookie: req.headers.cookie ?? "",
      "content-type": req.headers["content-type"] ?? "",
      authorization: req.headers.authorization ?? "",
    },
    body: bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined,
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value: string, key: string) => { headers[key] = value; });
  const responseBody = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, headers).end(responseBody);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`harness ready on ${ORIGIN}`);
});
