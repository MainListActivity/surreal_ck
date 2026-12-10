// MCP OAuth：discovery → 授权页与 scope 展示。**只到授权页为止，不实际授权**（授权写能力）。
// 混合口径：discovery 端点匿名可验；授权页需要 QA 登录态走完 IdP 重定向。
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { loginWithPassword } from "../helpers/auth";
import { roleCredentials, roleEnvNames } from "../helpers/roles";

test("mcp-oauth-anon: discovery 端点匿名可验", async ({ request }) => {
  const env = qaEnv();
  // 无 token 访问 MCP 端点 → 401 + WWW-Authenticate resource_metadata
  const mcpRes = await request.post(`${env.baseUrl}/api/ops/mcp`, {
    data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    headers: { "content-type": "application/json" },
  });
  expect(mcpRes.status(), "无 token 应 401").toBe(401);
  const wwwAuth = mcpRes.headers()["www-authenticate"] ?? "";
  expect(wwwAuth, "应带 resource_metadata 指针").toContain("resource_metadata");

  // protected-resource metadata
  const metaUrl = `${env.baseUrl}/api/ops/.well-known/oauth-protected-resource`;
  const metaRes = await request.get(metaUrl);
  expect(metaRes.status(), "protected-resource metadata 应可匿名获取").toBe(200);
  const meta = await metaRes.json();
  expect(meta.authorization_servers?.length ?? 0, "应声明 authorization_servers").toBeGreaterThan(0);

  // IdP authorization-server metadata：issuer 与 PKCE S256
  const asUrl = meta.authorization_servers[0];
  const asRes = await request.get(`${String(asUrl).replace(/\/+$/, "")}/.well-known/oauth-authorization-server`);
  expect(asRes.status(), "IdP metadata 可获取").toBe(200);
  const asMeta = await asRes.json();
  expect(asMeta.issuer, "issuer 字段存在").toBeTruthy();
  expect(
    (asMeta.code_challenge_methods_supported ?? []).includes("S256"),
    "IdP 应支持 PKCE S256",
  ).toBe(true);
});

test("mcp-oauth-consent: 授权页与 scope 展示（不点授权）", async ({ browser }) => {
  test.setTimeout(180_000);
  const creds = roleCredentials("primary");
  if (!creds) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }

  const env = qaEnv();
  const context = await browser.newContext({ locale: "zh-CN" });
  const page = await context.newPage();

  // 先建立 IdP 会话：走一遍应用登录，授权页就不用再登录
  const login = await loginWithPassword(page, creds!.email, creds!.password);
  if (!login.ok) {
    await context.close();
    test.skip(true, `登录失败无法继续：${login.detail}`);
  }

  // 构造 MCP 客户端授权 URL（PKCE 参数仅用于到达授权页，不完成交换）
  const metaRes = await page.request.get(`${env.baseUrl}/api/ops/.well-known/oauth-protected-resource`);
  const meta = await metaRes.json();
  const issuer = String(meta.authorization_servers[0]).replace(/\/+$/, "");
  const verifier = "qa-verifier-not-used-for-exchange-0123456789abcdef";
  const challenge = Buffer.from(verifier).toString("base64url");
  const params = new URLSearchParams({
    client_id: "qa-mcp-readonly-probe",
    redirect_uri: `${env.baseUrl}/auth/callback`,
    response_type: "code",
    scope: "openid test.provision",
    state: "qa-mcp-oauth",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${env.baseUrl}/api/ops/mcp`,
  });
  // 授权端点从 IdP metadata 发现（不硬编码路径——ma_hono 是 /authorize 而非 /connect/authorize）
  const asMetaRes = await page.request.get(`${issuer}/.well-known/oauth-authorization-server`);
  const asMeta = await asMetaRes.json();
  const authorizeEndpoint = String(asMeta.authorization_endpoint ?? `${issuer}/authorize`);
  await page.goto(`${authorizeEndpoint}?${params}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5_000);

  const bodyText = (await page.locator("body").textContent()) ?? "";
  // 两种可接受结果：
  //  a) 授权/同意页展示 scope 文案（client 已注册或动态注册场景）
  //  b) client 未注册错误页（同样证明链路到达 IdP 授权端点）
  const consentHints = /授权|同意|authorize|consent|test\.provision|scope/i;
  const clientErrorHints = /client|invalid|unauthorized|error/i;
  const reached = consentHints.test(bodyText) || clientErrorHints.test(bodyText);
  expect(
    reached,
    `授权端点应有响应内容（同意页或 client 错误页；实际片段：${bodyText.trim().slice(0, 150)}）`,
  ).toBe(true);

  if (consentHints.test(bodyText)) {
    // scope 展示核验：授权页应列出所请求 scope 的人类可读描述
    expect(/test\.provision|测试物料|provision/i.test(bodyText), "授权页应展示请求的 scope").toBe(true);
    test.info().annotations.push({ type: "note", description: "到达同意页并展示 scope——未点击授权" });
  } else {
    test.info().annotations.push({
      type: "note",
      description: "client_id 未注册（预期内）——链路到达 IdP 授权端点，scope 展示需真实 MCP 客户端复验",
    });
  }

  // 不点击任何授权/同意按钮，直接关闭
  await context.close();
});
