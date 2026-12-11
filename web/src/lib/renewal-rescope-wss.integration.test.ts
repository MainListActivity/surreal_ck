/**
 * P0 续期重签真 WSS 双库回归（dot 硬要求）。
 *
 * 真实组件：
 * - ma_hono 真实 createApp（内存仓储+真实 RS256 签名）——/scope 兑换全真
 * - SurrealDB fork 真实进程、双库 ws_a/ws_b、真 WebSocket
 * - atomicRescopeRenewal 生产代码原样跑（不是替身）
 *
 * 唯一合成处：subject_token 用 ma_hono 私钥直签（claim 形状与登录签发一致——
 * 续期浏览器链已由 real-idp spec 覆盖，此处聚焦 WSS 隔离语义）。
 * renew-scope 替身复刻生产端点语义：只读查 membership、保角色、经真 /scope 铸票。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { Surreal } from "surrealdb";
import { atomicRescopeRenewal, validateRescopedClaims } from "./renewal-rescope";

const MA_HONO = process.env.MA_HONO_REPO ?? new URL("../../../../ma_hono", import.meta.url).pathname;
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
const { generateKeyPair, exportJWK, exportSPKI, SignJWT } = await import("jose");

const NS = "main";
const WS_A = "ws_a";
const WS_B = "ws_b";
const USER_ID = "user_renewal_1";

let server: Server;
let apiBase: string;
let surrealProc: { kill(): void };
let rootDb: Surreal;
let wssUrl: string;
let subjectToken = "";
let userClientId = "";

async function bootMaHono() {
  const { sha256Base64Url } = await import(`${MA_HONO}/src/lib/hash.ts`);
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
  const tenantRepository = new MemoryTenantRepository([{
    id: "tenant_ck",
    slug: "ck",
    displayName: "ck",
    status: "active",
    issuers: [{
      id: "issuer_ck",
      issuerType: "platform_path",
      issuerUrl: ISSUER_BASE,
      domain: null,
      isPrimary: true,
      verificationStatus: "verified",
    }],
  }]);
  const clientId = "web-test-client";
  const clientSecret = "web-test-secret";
  const nowIso = new Date().toISOString();
  const webClient = {
    id: "record_web_test",
    tenantId: "tenant_ck",
    clientId,
    clientName: "web test",
    applicationType: "web",
    grantTypes: ["authorization_code"],
    redirectUris: [],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "client_secret_basic",
    clientSecretHash: await sha256Base64Url(clientSecret),
    trustLevel: "first_party_trusted",
    consentPolicy: "skip",
    clientProfile: "web",
    accessTokenAudience: null,
  };
  const clientRepository = new MemoryClientRepository([webClient]);
  const accessTokenClaimsRepository = new MemoryAccessTokenClaimsRepository();
  const fixedClaim = (id: string, claimName: string, fixedValue: string) => ({
    id, clientId: "record_web_test", tenantId: "tenant_ck",
    claimName, sourceType: "fixed" as const, userField: null, hookField: null,
    fixedValue, valueType: "string" as const, createdAt: nowIso, updatedAt: nowIso,
  });
  await accessTokenClaimsRepository.createMany([
    fixedClaim("claim_ns", "ns", NS),
    fixedClaim("claim_db", "db", "_system"),
    fixedClaim("claim_ac", "ac", "madocs"),
  ]);
  const userRepository = new MemoryUserRepository({
    users: [{
      id: USER_ID, tenantId: "tenant_ck", email: "renewal@example.test", emailVerified: true,
      username: null, displayName: "Renewal User", status: "active", expiresAt: null,
      createdAt: nowIso, updatedAt: nowIso,
    }],
  });
  const app = createApp({
    accessTokenClaimsRepository,
    auditRepository: new MemoryAuditRepository(),
    authorizationCodeRepository: new MemoryAuthorizationCodeRepository(),
    browserSessionRepository: new MemoryUserSessionRepository(),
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
    frameAncestors: "http://127.0.0.1",
    authorizeSessionResolver: async () => null,
  } as never);
  return { app: app as never, clientId, clientSecret, privateKey, publicJwk: material.key.publicJwk as Record<string, unknown> };
}

let ISSUER_BASE = "";
let ma: Awaited<ReturnType<typeof bootMaHono>>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  // ---- fork 双库 ----
  const port = 24000 + Math.floor(Math.random() * 5000);
  const password = crypto.randomUUID();
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  surrealProc = Bun.spawn([binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "test", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* boot */ }
    await sleep(50);
  }
  wssUrl = `ws://127.0.0.1:${port}/rpc`;

  // ---- ma_hono（需要知道 issuer 端口——先起 API 宿主再定 issuer） ----
  // 先起宿主拿到端口，再 boot ma_hono（issuer 依赖端口）。
  const host = createServer();
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  const apiPort = (host.address() as { port: number }).port;
  apiBase = `http://127.0.0.1:${apiPort}`;
  ISSUER_BASE = `${apiBase}/t/ck`;
  ma = await bootMaHono();
  server = host;

  // fork：双库 + JWT access 信任 ma_hono 公钥
  const pem = await exportSPKI(await import("jose").then((j) => j.importJWK(ma.publicJwk, "RS256")));
  rootDb = new Surreal();
  await rootDb.connect(wssUrl);
  await rootDb.signin({ username: "test", password });
  for (const db of [WS_A, WS_B]) {
    await rootDb.query(`USE NS ${NS}; DEFINE DATABASE IF NOT EXISTS ${db}; USE DB ${db};
      DEFINE ACCESS admin ON DATABASE TYPE JWT ALGORITHM RS256 KEY ${JSON.stringify(pem)};
      DEFINE TABLE probe SCHEMAFULL;
      DEFINE FIELD v ON probe TYPE int;`).collect();
  }

  // membership（renew-scope 替身的只读数据源）：user 是 ws_a admin，ws_b 无成员资格
  const memberships: Record<string, { role: "admin" | "participant" }> = { [WS_A]: { role: "admin" } };

  // subject_token：ma_hono 私钥直签（形状与登录签发一致）
  subjectToken = await new SignJWT({
    sub: USER_ID, client_id: ma.clientId, scope: "openid", aud: ma.clientId,
    ns: NS, db: "_system", ac: "madocs",
  })
    .setProtectedHeader({ alg: "RS256", kid: "kid-ck" })
    .setIssuer(ISSUER_BASE)
    .setSubject(USER_ID)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(ma.privateKey as never);

  // renew-scope 替身 + ma_hono 转发
  host.on("request", async (req, res) => {
    const url = new URL(req.url ?? "/", apiBase);
    if (url.pathname === "/api/session/renew-scope" && req.method === "POST") {
      const bodyText = await new Promise<string>((resolve) => {
        let d = ""; req.on("data", (c) => { d += c; }); req.on("end", () => resolve(d));
      });
      const { dbName } = JSON.parse(bodyText || "{}") as { dbName?: string };
      const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const member = dbName ? memberships[dbName] : undefined;
      if (!dbName || !member || !bearer) {
        res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "workspace-forbidden" }));
        return;
      }
      // 真 /scope 铸票（保角色 + RL）
      const scopeResponse = await ma.app.request(`${ISSUER_BASE}/scope`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${ma.clientId}:web-test-secret`).toString("base64")}`,
        },
        body: JSON.stringify({
          subject_token: bearer,
          claims: { db: dbName, ac: member.role, RL: member.role === "admin" ? ["Owner"] : ["Editor"] },
        }),
      });
      const scopeText = await scopeResponse.text();
      let scopeJson: Record<string, unknown>;
      try { scopeJson = JSON.parse(scopeText) as Record<string, unknown>; } catch { scopeJson = { parse_error: scopeText.slice(0, 200) }; }
      if (!scopeResponse.ok) {
        res.writeHead(502).end(JSON.stringify({ error: "exchange-failed", upstream: scopeJson }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ok: true, accessToken: scopeJson.access_token, expiresIn: scopeJson.expires_in,
      }));
      return;
    }
    // 其余路径转发真 ma_hono（JWKS 等）
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const upstream = await ma.app.request(`${apiBase}${url.pathname}${url.search}`, {
      method: req.method ?? "GET",
      headers: { "content-type": req.headers["content-type"] ?? "", authorization: req.headers.authorization ?? "" },
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const headers: Record<string, string> = {};
    upstream.headers.forEach((v: string, k: string) => { headers[k] = v; });
    res.writeHead(upstream.status, headers).end(Buffer.from(await upstream.arrayBuffer()));
  });
}, 60_000);

afterAll(async () => {
  server?.close();
  try { await rootDb?.close(); } catch { /* done */ }
  surrealProc?.kill();
});

test("双库回归：续期重签 ws_a——真 WSS 认证成功、写入落 ws_a、ws_b 零增量", async () => {
  // 连接 ws_a
  const conn = new Surreal();
  await conn.connect(wssUrl);
  // 候选票是 _system 固定 scope——连接 ws_a 的初始认证用 ws_a scope 票（经 renew 链拿第一张）
  const first = await atomicRescopeRenewal({
    candidateToken: subjectToken,
    lockedDbName: WS_A,
    expectedNamespace: NS,
    expectedSubject: USER_ID,
    apiBase,
    authenticateOnConnection: async (token) => conn.authenticate(token),
  });
  expect(first.kind).toBe("ok");

  // 写一行到当前会话（应在 ws_a）
  await conn.query("CREATE probe SET v = 1;").collect();

  // 续期重演：拿「新的候选票」（同形——固定 _system scope）再重签一次，仍锁 ws_a
  const renewed = await atomicRescopeRenewal({
    candidateToken: subjectToken,
    lockedDbName: WS_A,
    expectedNamespace: NS,
    expectedSubject: USER_ID,
    apiBase,
    authenticateOnConnection: async (token) => conn.authenticate(token),
  });
  expect(renewed.kind).toBe("ok");
  if (renewed.kind !== "ok") return;
  const claims = validateRescopedClaims(renewed.accessToken, { subject: USER_ID, namespace: NS, dbName: WS_A });
  expect(claims).toBe(true);

  // 续期后再写一行
  await conn.query("CREATE probe SET v = 2;").collect();
  await conn.close();

  // 对照核验（root 视角）：ws_a 两行、ws_b 零行
  await rootDb.use({ namespace: NS, database: WS_A });
  const aRows = await rootDb.query("SELECT v FROM probe ORDER BY v;").collect();
  expect(JSON.stringify(aRows[0])).toContain('"v":1');
  expect(JSON.stringify(aRows[0])).toContain('"v":2');
  await rootDb.use({ namespace: NS, database: WS_B });
  const bRows = await rootDb.query("SELECT v FROM probe;").collect();
  expect((bRows[0] as unknown[]).length).toBe(0);
}, 30_000);

test("负例：无成员资格的 ws_b 重签失败——候选票不进连接", async () => {
  const conn = new Surreal();
  await conn.connect(wssUrl);
  const result = await atomicRescopeRenewal({
    candidateToken: subjectToken,
    lockedDbName: WS_B,
    expectedNamespace: NS,
    expectedSubject: USER_ID,
    apiBase,
    authenticateOnConnection: async (token) => conn.authenticate(token),
  });
  expect(result.kind).toBe("rejected");
  await conn.close();
}, 30_000);

test("负例：claim 核对——sub/ns/db/ac/exp 错位一律拒", () => {
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const jwt = (claims: Record<string, unknown>) => `${encode({ alg: "RS256" })}.${encode(claims)}.sig`;
  const base = { sub: USER_ID, ns: NS, db: WS_A, ac: "admin", exp: Math.floor(Date.now() / 1000) + 600 };
  expect(validateRescopedClaims(jwt(base), { subject: USER_ID, namespace: NS, dbName: WS_A })).toBe(true);
  expect(validateRescopedClaims(jwt({ ...base, sub: "other" }), { subject: USER_ID, namespace: NS, dbName: WS_A })).toBe(false);
  expect(validateRescopedClaims(jwt({ ...base, ns: "other" }), { subject: USER_ID, namespace: NS, dbName: WS_A })).toBe(false);
  expect(validateRescopedClaims(jwt({ ...base, db: WS_B }), { subject: USER_ID, namespace: NS, dbName: WS_A })).toBe(false);
  expect(validateRescopedClaims(jwt({ ...base, ac: "madocs" }), { subject: USER_ID, namespace: NS, dbName: WS_A })).toBe(false);
  expect(validateRescopedClaims(jwt({ ...base, exp: 1 }), { subject: USER_ID, namespace: NS, dbName: WS_A })).toBe(false);
  expect(validateRescopedClaims("not-a-jwt", { subject: USER_ID, namespace: NS, dbName: WS_A })).toBe(false);
});
