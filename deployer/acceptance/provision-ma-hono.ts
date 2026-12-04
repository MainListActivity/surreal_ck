// 验收专用：在隔离的 ma_hono 测试实例上模拟负责人人工预建 BYOC 租户、客户端与首个管理员，
// 产出部署器 preProvisionedIdentity 读取的受限交接文件。生产租户由负责人在 IdP 管理端预建。
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  idp: { type: "string" }, "token-file": { type: "string" }, tenant: { type: "string" }, order: { type: "string" },
  "app-domain": { type: "string" }, "admin-email": { type: "string" }, "admin-name": { type: "string" }, slug: { type: "string" },
  audience: { type: "string" }, out: { type: "string" },
} });
const need = (key: keyof typeof values) => values[key] ?? (() => { throw new Error(`missing --${key}`); })();
const idp = need("idp"), token = (await Bun.file(need("token-file")).text()).trim(), out = need("out");

if (await Bun.file(out).exists()) {
  const existing = await Bun.file(`${out}.public.json`).json();
  console.log(JSON.stringify(existing));
  process.exit(0);
}

async function admin<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${idp}/admin${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${(await response.text()).slice(0, 200)}`);
  return await response.json() as T;
}

const slug = need("tenant"), appDomain = need("app-domain");
const tenants = await admin<{ tenants: { id: string; slug: string }[] }>("GET", "/tenants");
const tenant = tenants.tenants.find(entry => entry.slug === slug)
  ?? await admin<{ id: string; slug: string }>("POST", "/tenants", { slug, display_name: `BYOC ${slug}` });
const issuer = `${idp}/t/${slug}`;
const hookSecret = randomBytes(36).toString("base64url");
const audience = values.audience ?? `https://${appDomain}`;
const client = await admin<{ client_id: string; client_secret: string }>("POST", `/tenants/${tenant.id}/clients`, {
  client_name: `surreal_ck BYOC ${appDomain}`,
  client_profile: "web", application_type: "web",
  grant_types: ["authorization_code"], response_types: ["code"],
  redirect_uris: [`https://${appDomain}/auth/callback`],
  token_endpoint_auth_method: "client_secret_basic",
  access_token_audience: audience,
  claim_hook_url: `https://${appDomain}/api/internal/idp/default-scope`,
  claim_hook_auth_header_name: "authorization",
  claim_hook_auth_header_value: `Bearer ${hookSecret}`,
  access_token_custom_claims: [
    // 引擎按 ns/db/ac 定位库级 JWT access，缺 ns 会被当作根级 access。
    { claim_name: "ns", source_type: "fixed", fixed_value: "main" },
    { claim_name: "db", source_type: "hook", hook_field: "db" },
    { claim_name: "ac", source_type: "hook", hook_field: "ac" },
    { claim_name: "can_create_workspace", source_type: "hook", hook_field: "can_create_workspace" },
    { claim_name: "RL", source_type: "fixed", fixed_value: "[\"Owner\"]", value_type: "json" },
    // 工作区 admin JWT access 的 AUTHENTICATE 用 $token.email 建 user 记录。
    { claim_name: "email", source_type: "user_field", user_field: "email" },
  ],
});
// 只开放密码登录且关闭自助注册：首个管理员经激活链接设密码后登录。
await admin("PATCH", `/tenants/${tenant.id}/clients/${client.client_id}/auth-method-policy`, {
  password: { enabled: true, allow_registration: false },
});
const email = need("admin-email");
const user = await admin<{ user: { id: string }; activation_url: string | null }>("POST", `/tenants/${tenant.id}/users`, {
  email, display_name: values["admin-name"] ?? "Administrator",
});
if (!user.activation_url) throw new Error("provisioned user has no activation url");
const handoff = {
  orderId: need("order"), issuer,
  handoff: {
    administrator: { subject: user.user.id, email, name: values["admin-name"] ?? "Administrator", slug: need("slug") },
    clientSecret: client.client_secret,
    activationUrl: user.activation_url,
    hookSecret,
  },
};
const summary = { issuer, clientId: client.client_id, audience, subject: user.user.id };
await writeFile(out, JSON.stringify(handoff), { mode: 0o600, flag: "wx" });
await writeFile(`${out}.public.json`, JSON.stringify(summary), { mode: 0o600 });
console.log(JSON.stringify(summary));
