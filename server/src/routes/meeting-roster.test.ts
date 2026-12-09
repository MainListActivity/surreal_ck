import { expect, mock, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { RecordId } from "surrealdb";
import { RosterMeetingService } from "../meeting/roster";
import { handleError } from "../middleware/error";
import { createPublicProtection } from "../public-entry/protection";
import { hashToken, signPayload } from "../secure-token";
import { websocket } from "../websocket";
import { websocketProbe } from "../../test/websocket-probe";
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

test("闭会凭证可在核验前查询，免 Turnstile 且只消耗来源频率预算", async () => {
  const now = Date.parse("2026-07-01T09:30:00Z");
  const pass = "fixture." + "a".repeat(43);
  const meeting = new RecordId("roster_meeting", "fixture");
  const passRow = { meeting, status: "active", expires_at: new Date(now + 60_000) };
  const meetingRow = { title: "测试债权人会议", status: "open", scheduled_at: new Date(now), ends_at: new Date(now + 60_000) };
  const query = mock(async (sql: string, vars?: Record<string, unknown>) => {
    if (sql.includes("WHERE pass_hash = $hash")) {
      expect(vars).toEqual({ hash: hashToken(pass, pepper) });
      return [[passRow]];
    }
    expect(sql).toBe("SELECT title, status, scheduled_at, ends_at FROM $meeting;");
    return [[{ ...meetingRow, name: "敏感姓名", identity_code: "PRIVATE1234" }]];
  });
  const service = new RosterMeetingService({
    getPepper: () => pepper, now: () => now,
    resolveWorkspace: async () => ({ dbName: "ws_fixture" }), getSession: async () => ({ query }),
  });
  const verify = mock(async () => false);
  const protection = createPublicProtection({ enabled: true, verify, source: () => "192.0.2.70" });
  const app = new Hono().onError(handleError).use("*", protection.traffic).route("/", createMeetingRosterRoutes({
    service, protection, sourceIp: () => "192.0.2.70", workspaceScope: { async hasCurrentAdminScope() { return false; } },
  }));
  const get = (token = pass) => app.request(`${guest}/pass-status?${new URLSearchParams({ pass: token })}`);
  const open = await get();
  expect(open.status).toBe(200);
  expect(open.headers.get("Cache-Control")).toBe("no-store");
  expect(open.headers.has("Set-Cookie")).toBe(false);
  expect(await open.json()).toEqual({ status: "open", title: "测试债权人会议", scheduledAt: "2026-07-01T09:30:00.000Z" });
  meetingRow.ends_at = new Date(now);
  const closed = { status: "closed", title: "测试债权人会议", scheduledAt: "2026-07-01T09:30:00.000Z",
    message: "本场债权人会议已结束，请使用最新场次参会链接" };
  expect(await (await get()).json()).toEqual(closed);
  meetingRow.status = "closed";
  expect(await (await get()).json()).toEqual(closed);
  passRow.status = "revoked";
  expect(await (await get()).json()).toEqual({ status: "revoked", message: "该参会凭证已作废，请使用最新签发的参会凭证" });
  for (let attempt = 0; attempt < 26; attempt++) expect(await (await get("malformed")).json()).toMatchObject({ status: "invalid" });
  expect((await get()).status).toBe(429);
  expect(query).toHaveBeenCalledTimes(7);
  expect(verify).not.toHaveBeenCalled();
});

test("超过名册批签上限时返回中文 400", async () => {
  const response = await fixture(pepper).request(`${path}/roster_meeting:a/passes`, {
    method: "POST",
    body: JSON.stringify({ row_ids: Array.from({ length: 501 }, (_, i) => `ent_roster:${i}`) }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { code: "meeting-roster-invalid", message: "请选择 1 至 500 位有效的名册人员" } });
});

test("批签与重签 CSV 保留尾号列并安全转义同名债权人", async () => {
  const service = new RosterMeetingService({ getPepper: () => pepper });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    service, origin: site, workspaceScope: { async hasCurrentAdminScope() { return true; } },
    requireUser: () => async (c, next) => {
      c.set("user", { subject: "fixture", rawToken: "", raw: { db: "ws_fixture", ac: "admin" } });
      await next();
    },
  }));
  const entries = ["尾号 1001", "尾号 2002"].map((identityHint) => ({
    name: "＝同名债权人", pass: crypto.randomUUID(), code: "100000", identityHint, checkMode: "suffix4" as const,
  }));
  const issue = spyOn(service, "issue").mockResolvedValueOnce(entries).mockResolvedValueOnce(entries.slice(1));
  const batch = path + "/roster_meeting:a/passes";
  for (const [endpoint, body, tails] of [
    [batch, { row_ids: ["test_roster:first", "test_roster:second"] }, ["尾号 1001", "尾号 2002"]],
    [batch + "/reissue", { row_id: "test_roster:second" }, ["尾号 2002"]],
  ] as const) {
    const response = await app.request(endpoint, { method: "POST", body: JSON.stringify(body) });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toContain("text/csv");
    const [header, ...rows] = (await response.text()).trim().split("\r\n");
    expect(header).toBe("姓名,访问码,参会链接,身份尾号");
    expect(rows.map((row) => row.split(",").at(-1))).toEqual(tails);
    expect(rows.every((row) => row.startsWith("'＝同名债权人,") && row.includes("check_mode=suffix4"))).toBe(true);
  }
  expect(issue).toHaveBeenCalledTimes(2);
  issue.mockResolvedValueOnce(entries);
  const english = await app.request(batch, {
    method: "POST", headers: { "Accept-Language": "en" },
    body: JSON.stringify({ row_ids: ["test_roster:first", "test_roster:second"] }),
  });
  expect(english.status).toBe(200);
  expect(english.headers.get("Cache-Control")).toBe("no-store");
  const [header, ...rows] = (await english.text()).trim().split("\r\n");
  expect(header).toBe("Name,Access code,Meeting link,ID suffix");
  expect(rows.map((row) => row.split(",").at(-1))).toEqual(["Ending in 1001", "Ending in 2002"]);
  expect(rows.every((row) => row.startsWith("'＝同名债权人,") && row.includes("check_mode=suffix4"))).toBe(true);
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
  expect((await app.request(base + "/statements", { headers })).status).toBe(403);
  expect((await app.request(base + "/passes/roster_meeting_pass:a", { method: "DELETE", headers })).status).toBe(403);
  expect((await app.request(guest + "/raise-hand", { method: "POST", headers: { origin: site } })).status).toBe(401);
  expect((await app.request(guest + "/statements")).status).toBe(401);
  expect((await app.request(guest + "/statements", {
    method: "POST", headers: { origin: site }, body: JSON.stringify({ kind: "question", content: "提问" }),
  })).status).toBe(401);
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

test("Bun 升级前检查 Origin、票据角色与有效期、管理员工作区和会话 Cookie", async () => {
  const meeting = "roster_meeting:a";
  const other = "roster_meeting:b";
  const pass = "roster_meeting_pass:a";
  const exp = Date.now() + 180_000;
  let now = Date.now();
  let allowedDatabase = "ws_fixture";
  const service = new RosterMeetingService({
    getPepper: () => pepper,
    resolveWorkspace: async () => ({ dbName: "ws_fixture" }),
    getSession: async () => ({ query: async (sql, params) => {
      if (sql.startsWith("RETURN api::invoke")) return [{ status: 200, body: [{ name: "测试债权人" }] }];
      if (String(params?.id) === pass) return [[{
        id: new RecordId("roster_meeting_pass", "a"), meeting: new RecordId("roster_meeting", "a"),
        status: "active", expires_at: new Date(exp), roster_row: new RecordId("test_roster", "a"),
        lease_state: "waiting", lease_generation: 1, lease_session: "current", lease_expires_at: new Date(exp),
      }]];
      if (String(params?.id) === meeting) return [[{
        id: new RecordId("roster_meeting", "a"), title: "测试会议", status: "open", admission: "waiting",
      }]];
      return [[]];
    } }),
  });
  const app = new Hono().onError(handleError).route("/", createMeetingRosterRoutes({
    service, origin: site, streamNow: () => now,
    workspaceScope: { async hasCurrentAdminScope({ workspaceSlug, dbName }) {
      return workspaceSlug === "fixture" && dbName === allowedDatabase;
    } },
    requireUser: () => async (c, next) => {
      c.set("user", { subject: "fixture", rawToken: "", raw: {
        db: "ws_fixture", ac: c.req.header("access") ?? "admin", exp: exp / 1000,
      } });
      await next();
    },
  }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  const adminStream = `${path}/${encodeURIComponent(meeting)}/stream`;
  const creditorStream = (id: string) => `${guest}/stream?meeting=${encodeURIComponent(id)}`;
  const fetchAt = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), init);
  const rejectUpgrade = (path: string, headers: Record<string, string>) => fetchAt(path, { headers: {
    connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13",
    "sec-websocket-key": randomBytes(16).toString("base64"), ...headers,
  } });
  function cookie(id: string, cookieMeeting = id, deadline = exp, slot?: string) {
    const name = "__Secure-meeting-roster-" + createHash("sha256").update(id).digest("hex").slice(0, 8) + (slot ? `-${slot}` : "");
    const body = Buffer.from(JSON.stringify({ slug: "fixture", meeting: cookieMeeting, pass, generation: 1, session: "current", exp: deadline, slot }))
      .toString("base64url");
    return `${name}=${body}.${signPayload(body, pepper)}`;
  }
  async function issue(path: string, headers: Record<string, string> = {}, body?: object) {
    const response = await fetchAt(path, { method: "POST", headers, body: body && JSON.stringify(body) });
    expect(response.status).toBe(200);
    return await response.json() as { streamToken: string; meetingId?: string; expiresInSec: number };
  }
  try {
    const tokenPath = adminStream + "-token";
    expect((await fetchAt(tokenPath, { method: "POST", headers: { access: "participant" } })).status).toBe(403);
    const adminTicket = await issue(tokenPath);
    const publicTicket = await issue(guest + "/stream-token", { origin: site, cookie: cookie(meeting) }, { meetingId: meeting });
    expect(publicTicket).toMatchObject({ meetingId: meeting, expiresInSec: 60 });
    const scopedHeader = { origin: site, cookie: cookie(meeting), "X-Roster-Meeting": encodeURIComponent(meeting) };
    expect(await issue(guest + "/stream-token", scopedHeader)).toMatchObject({ meetingId: meeting, expiresInSec: 60 });
    expect((await fetchAt(guest + "/stream-token", { method: "POST", headers: scopedHeader, body: JSON.stringify({ meetingId: other }) })).status).toBe(401);
    const slot = "0123456789ab";
    const otherSlot = "abcdef012345";
    const bothCookies = cookie(meeting) + "; " + cookie(meeting, meeting, exp, slot);
    const slotHeaders = { ...scopedHeader, cookie: bothCookies, "X-Roster-Pass-Slot": slot };
    expect((await fetchAt(guest + "/session", { headers: slotHeaders })).status).toBe(200);
    for (const value of ["", "ABCDEF012345", "0123456789a", "0123456789abc", slot + "," + otherSlot, otherSlot]) {
      expect((await fetchAt(guest + "/session", { headers: { ...slotHeaders, "X-Roster-Pass-Slot": value } })).status).toBe(401);
    }
    expect((await fetchAt(guest + "/session", { headers: { cookie: bothCookies, "X-Roster-Pass-Slot": slot } })).status).toBe(401);
    const slotTicket = await issue(guest + "/stream-token", slotHeaders);

    const hostUrl = `${adminStream}?token=${adminTicket.streamToken}`;
    const guestUrl = creditorStream(meeting);
    for (const origin of [undefined, "null", "https://meeting.test.evil", "https://meeting.test/"]) {
      const headers = origin === undefined ? {} : { origin };
      expect((await rejectUpgrade(hostUrl, headers)).status).toBe(401);
      expect((await rejectUpgrade(guestUrl, { ...headers, cookie: cookie(meeting) })).status).toBe(401);
    }
    for (const url of [
      adminStream + "?token=invalid",
      adminStream.replace(encodeURIComponent(meeting), encodeURIComponent(other)) + "?token=" + adminTicket.streamToken,
      hostUrl.replace("/fixture/", "/other/"),
      adminStream + "?token=" + publicTicket.streamToken,
      guestUrl + "&token=" + adminTicket.streamToken,
      creditorStream(other) + "&token=" + publicTicket.streamToken,
    ]) expect((await rejectUpgrade(url, { origin: site })).status).toBe(401);
    for (const invalid of ["", cookie(other), cookie(meeting, other), cookie(meeting, meeting, Date.now() - 1)]) {
      expect((await rejectUpgrade(guestUrl, { origin: site, cookie: invalid })).status).toBe(401);
    }
    expect((await rejectUpgrade(guestUrl + "&token=invalid", scopedHeader)).status).toBe(401);
    const adminWs = websocketProbe(server.url, hostUrl, { origin: site });
    expect(await adminWs.next(0)).toMatchObject({ type: "snapshot", state: { status: "open", polls: [] } });
    expect((await rejectUpgrade(hostUrl, { origin: site })).status).toBe(401);
    const cookieWs = websocketProbe(server.url, guestUrl, { origin: site, cookie: cookie(meeting) });
    const tokenWs = websocketProbe(server.url, guestUrl + "&token=" + publicTicket.streamToken, { origin: site });
    const initial = { type: "snapshot", session: { state: "waiting", meetingId: meeting }, polls: [] };
    expect(await cookieWs.next(0)).toMatchObject(initial);
    expect(await tokenWs.next(0)).toMatchObject(initial);
    const slottedUrl = guestUrl + "&slot=" + slot;
    const ticketQuery = "&token=" + slotTicket.streamToken;
    for (const url of [guestUrl + ticketQuery, guestUrl + "&slot=" + otherSlot + ticketQuery,
      slottedUrl + "&slot=" + slot, slottedUrl.replace(slot, slot + "%0A")]) {
      expect((await rejectUpgrade(url, { origin: site, cookie: bothCookies })).status).toBe(401);
    }
    expect((await rejectUpgrade(slottedUrl, { origin: site, cookie: cookie(meeting) })).status).toBe(401);
    const slottedCookieWs = websocketProbe(server.url, slottedUrl, { origin: site, cookie: bothCookies });
    const slottedTicketWs = websocketProbe(server.url, slottedUrl + ticketQuery, { origin: site });
    expect(await slottedCookieWs.next(0)).toMatchObject(initial);
    expect(await slottedTicketWs.next(0)).toMatchObject(initial);

    const wrongDb = await issue(tokenPath);
    allowedDatabase = "ws_other";
    expect((await rejectUpgrade(`${adminStream}?token=${wrongDb.streamToken}`, { origin: site })).status).toBe(403);
    service.events.publish("ws_fixture", meeting, "admin");
    expect(await adminWs.closed()).toBe(4403);
    allowedDatabase = "ws_fixture";
    const [expiredAdmin, expiredCreditor] = await Promise.all([issue(tokenPath), issue(guest + "/stream-token", scopedHeader)]);
    now += 60_000;
    expect((await rejectUpgrade(`${adminStream}?token=${expiredAdmin.streamToken}`, { origin: site })).status).toBe(401);
    expect((await rejectUpgrade(`${guestUrl}&token=${expiredCreditor.streamToken}`, { origin: site })).status).toBe(401);
  } finally {
    server.stop(true);
  }
});

test("普通与正式会议的删除及再次确认均要求同工作区现任管理员", async () => {
  const app = fixture(pepper);
  for (const id of ["daily:r", "roster_meeting:a"]) {
    for (const operation of ["delete", "delete-confirmation"]) {
      for (const extra of [{}, { authorization: "Bearer fixture", workspace: "ws_other" }, { authorization: "Bearer fixture", access: "participant" }] as HeadersInit[]) {
        expect((await app.request(path + "/" + id + "/evidence/" + operation, { method: "POST", headers: extra })).status).toBe(403);
      }
    }
  }
});
