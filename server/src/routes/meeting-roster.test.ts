import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { RecordId } from "surrealdb";
import { RosterMeetingService } from "../meeting/roster";
import { handleError } from "../middleware/error";
import { createPublicProtection } from "../public-entry/protection";
import { hashToken, signPayload } from "../secure-token";
import { createMeetingRosterRoutes } from "./meeting-roster";

const site = "https://meeting.test";
const pepper = "x".repeat(32);
const path = "/api/workspaces/fixture/roster-meetings";
const guest = "/api/meeting/roster";
function fixture(value: string | undefined, proxy = false) {
  const service = new RosterMeetingService({
    getPepper: () => value,
    resolveWorkspace: async (slug) => slug === "fixture" ? { dbName: "ws_fixture" } : null,
    getSession: async () => ({ query: async () => [[]] }),
  });
  return new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    workspaceScope: { async hasCurrentAdminScope({ dbName }) { return dbName === "ws_fixture"; } },
    service, origin: site, trustedProxy: proxy, requireUser: () => async (c, next) => {
      c.set("user", { subject: "fixture", rawToken: "", raw: {
        db: c.req.header("workspace") ?? "ws_fixture", ac: c.req.header("access") ?? "admin", exp: Date.now() / 1000 + 60,
      } });
      await next();
    },
  }));
}

test("名册会议列表仅对目标工作区的管理员开放；空列表可读，未配置时返回 503", async () => {
  const app = fixture(pepper);
  for (const relative of ["", "/roster_meeting:a/passes", "/roster_meeting:a/live-state"]) {
    expect((await app.request(path + relative, { headers: { access: "participant" } })).status).toBe(403);
    expect((await app.request(path + relative, { headers: { workspace: "ws_other" } })).status).toBe(403);
  }
  const res = await app.request(path);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(await res.json()).toEqual({ meetings: [] });
  expect((await fixture(undefined).request(path)).status).toBe(503);
});

test("名册聚合接口沿用工作区管理员及公开会话的鉴权", async () => {
  const app = fixture(pepper);
  const missing = await app.request(path + "/roster_meeting:missing/live-state");
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: "meeting-roster-not-found" } });
  const denied = await app.request(guest + "/session?include=polls");
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual(await (await app.request(guest + "/session")).json());
});

test("超过名册批签上限时返回中文 400", async () => {
  const response = await fixture(pepper).request(`${path}/roster_meeting:a/passes`, {
    method: "POST",
    body: JSON.stringify({ row_ids: Array.from({ length: 501 }, (_, i) => `ent_roster:${i}`) }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { code: "meeting-roster-invalid", message: "请选择 1 至 500 位有效的名册人员" } });
});

test("公开错误统一、校验 Origin；仅在配置后信任代理的来源地址", async () => {
  const verify = (app: ReturnType<typeof fixture>, pass: string, ip = "192.0.2.1", origin = site) =>
    app.request(guest + "/verify", {
      method: "POST", headers: { Origin: origin, "CF-Connecting-IP": ip }, body: JSON.stringify({ pass, code: "000000" }),
    });
  const app = fixture(pepper);
  const first = await verify(app, "unknown");
  const denied = { error: { code: "meeting-roster-denied", message: "无法验证参会凭证" } };
  expect(first.status).toBe(401);
  expect(await first.json()).toEqual(denied);
  expect(first.headers.get("Cache-Control")).toBe("no-store");
  expect(await (await verify(app, "unknown", "192.0.2.1", "https://other.test")).json()).toEqual(denied);
  expect((await app.request(guest + "/session")).status).toBe(401);
  for (let i = 0; i < 4; i++) expect((await verify(app, "unknown")).status).toBe(401);
  expect((await verify(app, "unknown")).status).toBe(429);
  for (let i = 0; i < 24; i++) expect((await verify(app, `unknown${i}`, `192.0.2.${i + 2}`)).status).toBe(401);
  expect((await verify(app, "another", "192.0.2.100")).status).toBe(429);
  const trusted = fixture(pepper, true);
  for (let i = 0; i < 31; i++) expect((await verify(trusted, `unknown${i}`, `198.51.100.${i + 1}`)).status).toBe(401);
});

test("核验拒绝只记录固定原因，不泄漏凭证、名册数据或来源 IP", async () => {
  const pass = "fixture." + "a".repeat(43);
  const code = "867530";
  const check = "VISITOR-CHECK-117X";
  const name = "敏感姓名示例";
  const ip = "192.0.2.137";
  const turnstileToken = "valid-fixture-challenge";
  const id = new RecordId("roster_meeting_pass", "test");
  const meeting = new RecordId("roster_meeting", "test");
  const salt = "fixture";
  const codeHash = `${salt}.${signPayload(`access-code:${salt}:${code}`, pepper)}`;
  const service = new RosterMeetingService({
    getPepper: () => pepper,
    resolveWorkspace: async (slug) => slug === "fixture" ? { dbName: "ws_fixture" } : null,
    getSession: async () => ({ query: async (sql, vars) => {
      if (sql.startsWith("SELECT * FROM roster_meeting_pass")) {
        return vars?.hash === hashToken(pass, pepper) ? [[{
          id, meeting, status: "active", code_hash: codeHash, failure_count: 0,
          expires_at: new Date(Date.now() + 60_000), roster_row: new RecordId("roster", "test"),
        }]] : [[]];
      }
      if (sql.startsWith("SELECT * FROM $id")) return [[{ id: meeting, status: "open", check_field: "check", check_mode: "full" }]];
      if (sql.startsWith("RETURN api::invoke")) return [{ status: 200, body: [{ name, check_value: "STORED-CHECK-117X" }] }];
      return [[]];
    } }),
  });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    service, origin: site, sourceIp: () => ip, workspaceScope: { async hasCurrentAdminScope() { return false; } },
    protection: createPublicProtection({ enabled: true, source: () => ip, verify: async (token) => token === turnstileToken }),
  }));
  const payload = { pass, code, check, turnstileToken };
  const verify = (body: object, origin = site) => app.request(guest + "/verify", {
    method: "POST", headers: { origin, "cf-connecting-ip": ip }, body: JSON.stringify(body),
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const responses = [
      await verify(payload, "https://wrong.test"),
      await verify({ ...payload, name }),
      await verify({ ...payload, turnstileToken: undefined }),
      await verify({ ...payload, turnstileToken: "invalid-fixture-challenge" }),
      await verify({ ...payload, pass: "missing." + "b".repeat(43) }),
      await verify({ ...payload, pass: "fixture." + "b".repeat(43) }),
      await verify({ ...payload, code: "invalid-fixture-code" }),
    ];
    for (let i = 0; i < 5; i++) responses.push(await verify(payload));
    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: { code: "meeting-roster-denied", message: "无法验证参会凭证" } });
      expect(response.headers.has("Set-Cookie")).toBe(false);
    }
    expect(warn.mock.calls).toEqual([
      "origin_mismatch", "invalid_body", "turnstile_missing", "turnstile_failed", "workspace_missing",
      "pass_not_found", "code_mismatch", ...Array<string>(4).fill("check_mismatch"), "pass_rate_limited",
    ].map(reason => ["[meeting-roster] verify rejected", { reason }]));
    const logs = JSON.stringify(warn.mock.calls);
    for (const secret of [pass, code, check, name, ip, turnstileToken, "STORED-CHECK-117X"]) expect(logs).not.toContain(secret);
  } finally {
    warn.mockRestore();
  }
});

test("普通参会身份不能读取或调用任一主持管控接口", async () => {
  const app = fixture(pepper);
  const base = path + "/roster_meeting:a";
  const headers = { access: "participant" };
  expect((await app.request(base + "/moderation", { headers })).status).toBe(403);
  expect((await app.request(base + "/polls", { headers })).status).toBe(403);
  for (const body of [
    { action: "lock", locked: true }, { action: "focus", focus: "screen" },
    { action: "allow", identity: crypto.randomUUID() }, { action: "withdraw", identity: crypto.randomUUID() }, { action: "mute-all" },
  ]) {
    expect((await app.request(base + "/moderation", { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(403);
  }
  expect((await app.request(base + "/end", { method: "POST", headers })).status).toBe(403);
  expect((await app.request(base + "/passes/roster_meeting_pass:a", { method: "DELETE", headers })).status).toBe(403);
  expect((await app.request(guest + "/raise-hand", { method: "POST", headers: { origin: site } })).status).toBe(401);
});

test("名册公开接口的未捕获错误返回中文提示", async () => {
  const app = new Hono().onError(handleError);
  app.get(guest + "/polls", () => { throw new Error("unexpected database failure"); });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await app.request(guest + "/polls");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: { code: "internal", message: "名册会议服务暂不可用，请稍后重试" } });
  } finally {
    log.mockRestore();
  }
});
