import { describe, expect, test } from "bun:test";
import { HttpIdpAdminClient } from "./idp-admin-client";

type Req = { url: string; method: string; body?: unknown; auth?: string | null; signal?: AbortSignal | null };

function fakeFetch(handlers: Record<string, (req: Req) => { status: number; body: unknown }>) {
  const log: Req[] = [];
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const req: Req = {
      url: u.pathname,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: new Headers(init?.headers).get("authorization"),
      signal: init?.signal,
    };
    log.push(req);
    const key = `${req.method} ${req.url}`;
    const handler = handlers[key];
    if (!handler) return new Response(JSON.stringify({ error: "unmocked" }), { status: 500 });
    const { status, body } = handler(req);
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { impl: impl as typeof fetch, log };
}

const CONFIG = {
  baseUrl: "https://o.maplayer.top",
  provisionToken: "provision-token-fixture",
  tenantSlug: "ck",
};

function baseHandlers(overrides: Record<string, (req: Req) => { status: number; body: unknown }> = {}) {
  return {
    "GET /admin/tenants": () => ({ status: 200, body: { tenants: [{ id: "t-1", slug: "ck" }] } }),
    "POST /admin/tenants/t-1/users": () => ({
      status: 201,
      body: {
        user: { id: "u-1", email: "lawyer@example.com", display_name: "陈律师", status: "provisioned" },
        activation_url: "https://o.maplayer.top/activate-account?token=ONE_TIME",
      },
    }),
    "GET /admin/tenants/t-1/users": () => ({ status: 200, body: { users: [] } }),
    ...overrides,
  };
}

describe("G2 HttpIdpAdminClient (provision token)", () => {
  test("新建用户：tenants→POST users，Bearer 为 provision token，不请求 /admin/login", async () => {
    const { impl, log } = fakeFetch(baseHandlers());
    const client = new HttpIdpAdminClient(CONFIG, impl);
    const result = await client.ensureUser({ email: "lawyer@example.com", displayName: "陈律师" });
    expect(result.created).toBe(true);
    expect(result.user.id).toBe("u-1");
    expect(result.activationUrl).toContain("activate-account?token=");
    expect(log.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /admin/tenants",
      "POST /admin/tenants/t-1/users",
    ]);
    expect(log.every((r) => r.url !== "/admin/login")).toBe(true);
    expect(log.every((r) => r.auth === "Bearer provision-token-fixture")).toBe(true);
    expect(log.every((r) => r.signal == null)).toBe(true);
    expect(JSON.stringify(log)).not.toContain("admin@");
    expect(JSON.stringify(log)).not.toContain("password");
  });

  test.each([
    [409, "email_delivery_disabled"],
    [429, "email_rate_limited"],
    [403, "forbidden"],
  ] as const)("邮件通道不可用（%i %s）时回退为可复制激活链接", async (status, error) => {
    const success = {
      status: 201,
      body: {
        user: { id: "u-1", email: "lawyer@example.com", display_name: "陈律师", status: "provisioned" },
        activation_url: "https://o.maplayer.top/activate-account?token=MANUAL_COPY",
      },
    };
    const { impl, log } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users": (req) => req.body && Reflect.get(req.body, "send_invitation") === true
        ? { status, body: { error } }
        : success,
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    const result = await client.ensureUser({ email: "lawyer@example.com", displayName: "陈律师", sendInvitation: true });
    expect(result.created).toBe(true);
    expect(result.activationUrl).toBe("https://o.maplayer.top/activate-account?token=MANUAL_COPY");
    const posts = log.filter((r) => r.method === "POST" && r.url === "/admin/tenants/t-1/users");
    expect(posts).toHaveLength(2);
    expect(posts[0]?.body).toMatchObject({ send_invitation: true });
    expect(posts[1]?.body).not.toHaveProperty("send_invitation");
  });

  test("邮件投递失败仍使用 IdP 返回的一次性链接；重签发同样回退", async () => {
    const { impl, log } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users": () => ({
        status: 201,
        body: {
          user: { id: "u-1", email: "lawyer@example.com", display_name: "陈律师", status: "provisioned" },
          activation_url: "https://o.maplayer.top/activate-account?token=MAIL_FAILED_COPY",
          email_delivery: "failed",
        },
      }),
      "POST /admin/tenants/t-1/users/u-1/reissue-activation": (req) => req.body && Reflect.get(req.body, "send_invitation") === true
        ? { status: 409, body: { error: "email_delivery_disabled" } }
        : {
            status: 200,
            body: {
              user: { id: "u-1", email: "lawyer@example.com", display_name: "陈律师", status: "provisioned" },
              activation_url: "https://o.maplayer.top/activate-account?token=REISSUE_MANUAL",
            },
          },
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    const created = await client.ensureUser({ email: "lawyer@example.com", displayName: "陈律师", sendInvitation: true });
    expect(created.activationUrl).toContain("MAIL_FAILED_COPY");
    expect(created.emailDelivery).toBe("failed");
    const reissued = await client.reissueActivation("u-1", { sendInvitation: true });
    expect(reissued.activationUrl).toContain("REISSUE_MANUAL");
    expect(reissued.emailDelivery).toBeUndefined();
    const reissuePosts = log.filter((r) => r.url === "/admin/tenants/t-1/users/u-1/reissue-activation");
    expect(reissuePosts).toHaveLength(2);
    expect(reissuePosts[0]?.body).toEqual({ send_invitation: true });
    expect(reissuePosts[1]?.body).toBeUndefined();
    await expect(client.reissueActivation("u-1", { sendInvitation: true, requireEmail: true })).rejects.toThrow("Invitation email unavailable");
    expect(log.filter(r => r.url.endsWith("/reissue-activation"))).toHaveLength(3);
  });

  test("带撤销证明的建号与撤销分别限定等待时长", async () => {
    const { impl, log } = fakeFetch(baseHandlers({
      // test-kit 开通（带撤销凭证）必须走专用开户入口（dot 复核终版：显式来源证明）
      "POST /admin/tenants/t-1/users/test-provision": () => ({
        status: 201,
        body: { user: { id: "u-1", email: "lawyer@example.com" }, cancellable: true },
      }),
      "POST /admin/tenants/t-1/users/cancel-provision": () => ({ status: 204, body: null }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    const cancellationToken = crypto.randomUUID();
    await client.ensureUser({ email: "lawyer@example.com", displayName: "测试", cancellationToken });
    await client.cancelProvision(cancellationToken);
    const [tenant, provision, cancel] = log;
    expect(provision?.url).toBe("/admin/tenants/t-1/users/test-provision");
    expect(tenant?.signal).toBeInstanceOf(AbortSignal);
    expect(provision?.signal).toBe(tenant?.signal);
    expect(cancel?.signal).toBeInstanceOf(AbortSignal);
    expect(cancel?.signal).not.toBe(provision?.signal);
  });

  test("按 user id 撤销未激活邀请：请求只携带 user_id，409 映射为 not_provisioned", async () => {
    let status = 204;
    const { impl, log } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users/cancel-provision": () => ({ status, body: status === 409 ? { error: "invalid_state" } : null }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);

    expect(await client.cancelProvisionedUser("u-1")).toBe("cancelled");
    expect(log.at(-1)?.body).toEqual({ user_id: "u-1" });
    expect(JSON.stringify(log.at(-1)?.body)).not.toContain("cancellation_token");
    status = 409;
    expect(await client.cancelProvisionedUser("u-1")).toBe("not_provisioned");
  });

  test("仅对 IdP 409 invalid_state 后精确核对的已禁用账号返回 disabled", async () => {
    let status = "disabled";
    let id = "u-1";
    let error = "invalid_state";
    const email = "lawyer@example.com";
    const { impl, log } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users/cancel-provision": () => ({ status: 409, body: { error } }),
      "GET /admin/tenants/t-1/users": () => ({ status: 200, body: { users: [{ id, email, status }] } }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    const proof = crypto.randomUUID();
    const expected = { id, email };
    expect(await client.cancelProvision(proof, expected)).toBe("disabled");
    status = "active";
    await expect(client.cancelProvision(proof, expected)).rejects.toMatchObject({ status: 409 });
    status = "disabled";
    id = "u-other";
    await expect(client.cancelProvision(proof, expected)).rejects.toMatchObject({ status: 409 });
    error = "unexpected";
    await expect(client.cancelProvision(proof, expected)).rejects.toMatchObject({ status: 409 });
    expect(log.at(-1)?.method).toBe("POST");
    expect(log.some((entry) => entry.method === "PATCH")).toBe(false);
  });

  test("409 后核对用户时，响应体读取超时不被归为永久冲突", async () => {
    const { impl } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users/cancel-provision": () => ({ status: 409, body: { error: "invalid_state" } }),
    }));
    const timeout = new DOMException("fixture", "TimeoutError");
    const client = new HttpIdpAdminClient(CONFIG, async (url, init) => {
      if (new URL(url).pathname === "/admin/tenants/t-1/users") {
        return new Response(new ReadableStream({ start(controller) { controller.error(timeout); } }));
      }
      return impl(url, init);
    });
    await expect(client.cancelProvision(crypto.randomUUID(), { id: "u-1", email: "lawyer@example.com" }))
      .rejects.toBe(timeout);
  });

  test("409 → 列表按邮箱幂等复用，不重发激活链接", async () => {
    const { impl, log } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users": () => ({ status: 409, body: { error: "conflict" } }),
      "GET /admin/tenants/t-1/users": () => ({
        status: 200,
        body: { users: [
          { id: "u-other", email: "other@example.com", display_name: "别人", status: "active" },
          { id: "u-9", email: "Lawyer@Example.com ", display_name: "陈律师", status: "active" },
        ] },
      }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    const result = await client.ensureUser({ email: "lawyer@example.com", displayName: "陈律师" });
    expect(result.created).toBe(false);
    expect(result.user.id).toBe("u-9");
    expect(result.activationUrl).toBeNull();
    expect(log.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /admin/tenants",
      "POST /admin/tenants/t-1/users",
      "GET /admin/tenants/t-1/users",
    ]);
    expect(log.every((r) => r.auth === "Bearer provision-token-fixture")).toBe(true);
  });

  test("租户不存在 → idp-admin-tenant-missing", async () => {
    const { impl, log } = fakeFetch(baseHandlers({
      "GET /admin/tenants": () => ({ status: 200, body: { tenants: [{ id: "t-1", slug: "other" }] } }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    await expect(client.ensureUser({ email: "a@b.c", displayName: "x" }))
      .rejects.toMatchObject({ code: "idp-admin-tenant-missing" });
    expect(log.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /admin/tenants"]);
  });

  test("409 但查无此人 → idp-admin-user-conflict-unresolved", async () => {
    const { impl } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users": () => ({ status: 409, body: { error: "conflict" } }),
      "GET /admin/tenants/t-1/users": () => ({ status: 200, body: { users: [] } }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    await expect(client.ensureUser({ email: "a@b.c", displayName: "x" }))
      .rejects.toMatchObject({ code: "idp-admin-user-conflict-unresolved" });
  });

  test("401/403 不重试 login，直接 provision-failed", async () => {
    const { impl, log } = fakeFetch(baseHandlers({
      "POST /admin/tenants/t-1/users": () => ({ status: 403, body: { error: "forbidden" } }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    await expect(client.ensureUser({ email: "a@b.c", displayName: "x" }))
      .rejects.toMatchObject({ code: "idp-admin-provision-failed", status: 403 });
    expect(log.some((r) => r.url === "/admin/login")).toBe(false);
    expect(log.filter((r) => r.method === "POST" && r.url.endsWith("/users"))).toHaveLength(1);
  });
test("disableUser：先 user.read 核对——已禁用幂等成功不发 PATCH；active 才 PATCH；404 幂等不抛错", async () => {
    const { impl, log } = fakeFetch(baseHandlers({
      "GET /admin/tenants/t-1/users": () => ({
        status: 200,
        body: { users: [
          { id: "u-1", email: "a@example.com", display_name: "甲", status: "active" },
          { id: "u-disabled", email: "b@example.com", display_name: "乙", status: "disabled" },
          { id: "u-gone", email: "c@example.com", display_name: "丙", status: "active" },
          { id: "u-403", email: "d@example.com", display_name: "丁", status: "active" },
          { id: "u-tenant404", email: "e@example.com", display_name: "戊", status: "active" },
          { id: "u-opaque404", email: "f@example.com", display_name: "己", status: "active" },
        ] },
      }),
      "PATCH /admin/tenants/t-1/users/u-1": () => ({ status: 200, body: { user: { id: "u-1", status: "disabled" } } }),
      "PATCH /admin/tenants/t-1/users/u-gone": () => ({ status: 404, body: { error: "user_not_found" } }),
      "PATCH /admin/tenants/t-1/users/u-403": () => ({ status: 403, body: { error: "forbidden" } }),
      "PATCH /admin/tenants/t-1/users/u-tenant404": () => ({ status: 404, body: { error: "tenant_not_found" } }),
      "PATCH /admin/tenants/t-1/users/u-opaque404": () => ({ status: 404, body: null }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    await client.disableUser("u-1");
    // 已禁用：幂等成功且完全不发 PATCH——无 user.write 也能收敛半态主体。
    const before = log.filter((r) => r.method === "PATCH").length;
    await client.disableUser("u-disabled");
    expect(log.filter((r) => r.method === "PATCH").length).toBe(before);
    await client.disableUser("u-gone");
    await expect(client.disableUser("u-403")).rejects.toThrow(/禁用用户失败（403）/);
    await expect(client.disableUser("u-tenant404")).rejects.toThrow(/非预期 404/);
    await expect(client.disableUser("u-opaque404")).rejects.toThrow(/非预期 404/);
    const patch = log.filter((r) => r.method === "PATCH");
    expect(patch[0]?.url).toBe("/admin/tenants/t-1/users/u-1");
    expect(patch[0]?.body).toEqual({ status: "disabled" });
    expect(patch[0]?.auth).toBe("Bearer provision-token-fixture");
    // PATCH 只发给真正 active 的账号（u-1/u-gone/u-403/u-tenant404/u-opaque404），已禁用的不发。
    expect(patch.map((r) => r.url).filter((u) => u.endsWith("u-disabled"))).toHaveLength(0);
  });

  test("disableUser 预核对拒绝：查不到、列表查询失败、状态不明一律抛错且不发 PATCH", async () => {
    const { impl, log } = fakeFetch(baseHandlers({
      "GET /admin/tenants/t-1/users": () => ({
        status: 200,
        body: { users: [
          { id: "u-weird", email: "w@example.com", display_name: "怪", status: "archived" },
        ] },
      }),
    }));
    const client = new HttpIdpAdminClient(CONFIG, impl);
    await expect(client.disableUser("u-absent")).rejects.toThrow(/查不到/);
    await expect(client.disableUser("u-weird")).rejects.toThrow(/状态不明/);
    expect(log.filter((r) => r.method === "PATCH")).toHaveLength(0);

    const { impl: implDown, log: logDown } = fakeFetch(baseHandlers({
      "GET /admin/tenants/t-1/users": () => ({ status: 503, body: { error: "down" } }),
    }));
    const clientDown = new HttpIdpAdminClient(CONFIG, implDown);
    await expect(clientDown.disableUser("u-1")).rejects.toThrow(/用户列表不可用/);
    expect(logDown.filter((r) => r.method === "PATCH")).toHaveLength(0);
  });
});
