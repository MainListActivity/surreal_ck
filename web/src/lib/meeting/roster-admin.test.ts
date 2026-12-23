import { meetingZh } from "../i18n/meeting.zh";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRosterAdminApi } from "./roster-admin";

test("管理员客户端使用访问令牌并安全编码路径，CSV 不作为 JSON 读取", async () => {
  const requests: { path: unknown; options?: RequestInit }[] = [];
  const csv = "姓名,访问码,参会链接,身份尾号\r\n同名债权人,,,尾号 1001\r\n同名债权人,,,尾号 2002\r\n";
  const api = createRosterAdminApi("fixture", async () => "fixture-token", Object.assign(async (path: unknown, options?: RequestInit) => {
    requests.push({ path, options });
    return requests.length === 1 ? Response.json({ meetings: [] }) : new Response("\uFEFF" + csv, { headers: { "Content-Type": "text/csv" } });
  }, { preconnect: () => {} }));
  expect(await api.list()).toEqual([]);
  const issued = await api.issue("roster_meeting:a", ["ent_fixture:b", "ent_fixture:c"]);
  expect(await issued.text()).toBe(csv);
  expect(new Uint8Array(await issued.arrayBuffer()).slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
  expect(await (await api.reissue("roster_meeting:a", "ent_fixture:b")).text()).toBe(csv);
  expect(requests[1]?.path).toBe("/api/workspaces/fixture/roster-meetings/roster_meeting%3Aa/passes");
  expect(requests[1]?.options?.body).toBe(JSON.stringify({ row_ids: ["ent_fixture:b", "ent_fixture:c"] }));
  expect(requests[2]?.path).toBe("/api/workspaces/fixture/roster-meetings/roster_meeting%3Aa/passes/reissue");
  expect(requests[1]?.options?.credentials).toBe("omit");
  expect(new Headers(requests[1]?.options?.headers).get("Authorization")).toBe("Bearer fixture-token");
  expect(new Headers(requests[1]?.options?.headers).get("Accept-Language")).toBe("zh");
  await api.reissue("roster_meeting:a", "ent_fixture:b", "en");
  expect(new Headers(requests[3]?.options?.headers).get("Accept-Language")).toBe("en");
  expect(requests[3]?.options?.credentials).toBe("omit");
  await expect(createRosterAdminApi("fixture", async () => null).list()).rejects.toMatchObject({ status: 401 });
});

test("主持人客户端按会议读写表决与归档配置", async () => {
  const requests: { path: unknown; init?: RequestInit }[] = [];
  const targets = { attendanceSheet: "sheet:a", voteSheet: "sheet:b", ballotSheet: "sheet:c" };
  const config = { ...targets, weightField: "score" };
  const poll = { title: "议题", options: [{ key: "yes", label: "同意" }], allowChange: true, deadline: "2026-11-26T00:00:00Z" };
  const api = createRosterAdminApi("例", async () => "fixture-token", Object.assign(async (path: unknown, init?: RequestInit) => {
    requests.push({ path, init });
    if (init?.method === "PUT" || (init?.method === "POST" && String(path).endsWith("/polls"))) return new Response(null, { status: 204 });
    if (String(path).endsWith("/polls")) return Response.json({ polls: [] });
    if (String(path).endsWith("/statements")) return Response.json({ statements: [] });
    if (String(path).endsWith("/archive")) return Response.json(targets);
    return Response.json({ ...config, defaults: { agenda: [poll] } });
  }, { preconnect: () => {} }));
  expect(await api.polls("roster_meeting:a")).toEqual([]);
  await api.createPoll("roster_meeting:a", poll);
  expect(await api.archiveConfig("roster_meeting:a")).toMatchObject(config);
  await api.saveArchiveConfig("roster_meeting:a", config);
  expect(await api.archive("roster_meeting:a")).toEqual(targets);
  expect(await api.statements("roster_meeting:a")).toEqual([]);
  const base = "/api/workspaces/%E4%BE%8B/roster-meetings/roster_meeting%3Aa";
  expect(requests.map(({ path, init }) => [path, init?.method])).toEqual([
    [base + "/polls", "GET"], [base + "/polls", "POST"], [base + "/archive-config", "GET"],
    [base + "/archive-config", "PUT"], [base + "/archive", "POST"], [base + "/statements", "GET"],
  ]);
  expect(requests[1]?.init?.body).toBe(JSON.stringify(poll));
  expect(requests[3]?.init?.body).toBe(JSON.stringify(config));
});

test("管理端通过一个带管理员令牌的请求获取会议实时状态", async () => {
  const snapshot = { status: "open", room_id: null, passes: [], waiting: [], moderation: null, polls: [] };
  const requests: [string, string | undefined, string | null][] = [];
  const api = createRosterAdminApi("例", async () => "fixture-token", Object.assign(async (url: unknown, init?: RequestInit) => {
    requests.push([String(url), init?.method, new Headers(init?.headers).get("Authorization")]);
    return Response.json(snapshot);
  }, { preconnect: () => {} }));
  expect(await api.liveState("roster_meeting:a/b")).toEqual(snapshot);
  expect(requests).toEqual([[
    "/api/workspaces/%E4%BE%8B/roster-meetings/roster_meeting%3Aa%2Fb/live-state", "GET", "Bearer fixture-token",
  ]]);
});

test("管理端只在 HTTPS 签发请求携带 OIDC，WebSocket 路径与 HTTP 聚合路径独立", async () => {
  const meeting = "roster_meeting:a/b";
  const path = "/api/workspaces/%E4%BE%8B/roster-meetings/roster_meeting%3Aa%2Fb/stream";
  const api = createRosterAdminApi("例", async () => "fixture-oidc", Object.assign(async (url: unknown, init?: RequestInit) => {
    expect(url).toBe(path + "-token");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-oidc");
    return Response.json({ streamToken: "fixture-stream", expiresInSec: 60 });
  }, { preconnect: () => {} }));
  expect(api.streamPath(meeting)).toBe(path);
  expect(await api.streamToken(meeting)).toEqual({ streamToken: "fixture-stream", expiresInSec: 60 });
});

test("主持端识别媒体房间丢失，保留其他会控错误", async () => {
  let code = "meeting-roster-room-unavailable";
  const api = createRosterAdminApi("fixture", async () => "fixture-token", Object.assign(async () => (
    Response.json({ error: { code, message: "会议状态变化" } }, { status: 409 })
  ), { preconnect: () => {} }));
  expect(await api.moderation("roster_meeting:a")).toBeNull();
  expect(await api.moderate("roster_meeting:a", { action: "mute-all" })).toBeNull();
  code = "meeting-roster-conflict";
  await expect(api.moderation("roster_meeting:a")).rejects.toMatchObject({ code, status: 409 });

  const screen = readFileSync(new URL("../../features/meeting/RosterMeetingAdmin.svelte", import.meta.url), "utf8");
  expect(screen).toContain("copy.mediaUnavailable");
  expect(screen).toContain("copy.restartMedia");
  expect(meetingZh.rosterMeetingAdmin.mediaUnavailable).toBe("媒体房间已不可用，可以重新开启或直接结束大会。");
  expect(meetingZh.rosterMeetingAdmin.restartMedia).toBe("重新开启媒体房间");
  expect(screen).toContain("item.failure_count > 0");
  expect(screen).toContain("Date.parse(lockedUntil) > Date.now()");
});

test("结会后参会凭证列表保留吊销入口并明示不能再入会，吊销后即时更新该行状态", () => {
  const screen = readFileSync(new URL("../../features/meeting/RosterMeetingAdmin.svelte", import.meta.url), "utf8");
  const passList = screen.slice(screen.indexOf("{copy.meetingPasses}"));
  expect(passList).toContain('{#if current.status === "closed" && !current.settlement_pending && activePasses.size}<p class="hint">{copy.closedPassesHint}</p>{/if}');
  const closedBranch = passList.slice(passList.indexOf('{:else if item.status === "active" && item.lease_state !== "kicked" && !current.settlement_pending}'));
  expect(closedBranch.indexOf("revokePass(current, item.id)")).toBeGreaterThan(0);
  expect(closedBranch.slice(0, closedBranch.indexOf("{/if}"))).not.toContain("api.reissue");
  expect(screen).toContain('passes = passes.map((entry) => entry.id === passId ? { ...entry, status: "revoked" } : entry);');
  expect(screen).toContain('if (target.status === "open") nudgeLiveState();\n    else await refreshLiveState().catch(() => undefined);');
  expect(screen).toContain('if (target.status === "closed") return pass.lease_state === "admitted" ? copy.closedReceiptOnly : copy.closedNoEntry;');
  expect(meetingZh.rosterMeetingAdmin.closedNoEntry).toBe("会议已结束，不能再入会");
  expect(meetingZh.rosterMeetingAdmin.closedPassesHint).toContain("吊销");
});

test.each(["%E2%9F%A82fixture%E2%9F%A9", "⟨2fixture⟩"])("存证下载识别带括号的会议编号（%s）并返回流", async (grantId) => {
  const path = "/api/workspaces/fixture/roster-meetings/roster_meeting%3A%E2%9F%A82fixture%E2%9F%A9/evidence";
  const content = new Response("tar");
  const requests: [string, string | undefined][] = [];
  const api = createRosterAdminApi("fixture", async () => "fixture-token", Object.assign(async (url: unknown, init?: RequestInit) => {
    requests.push([String(url), init?.method]);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-token");
    return init?.method === "POST"
      ? Response.json({ url: path.replace("%E2%9F%A82fixture%E2%9F%A9", grantId) + "/download?ticket=fixture" })
      : content;
  }, { preconnect: () => {} }));
  expect(await api.downloadEvidence("roster_meeting:⟨2fixture⟩")).toBe(content);
  expect(content.bodyUsed).toBe(false);
  expect(requests).toEqual([[path + "/grant", "POST"], [path + "/download?ticket=fixture", "GET"]]);
});

test("存证下载拒绝其它工作区的票据链接", async () => {
  const fetcher = Object.assign(async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") throw new Error("不应发送下载请求");
    return Response.json({ url: "/api/workspaces/other/roster-meetings/roster_meeting%3A⟨2fixture⟩/evidence/download?ticket=fixture" });
  }, { preconnect: () => {} });
  const api = createRosterAdminApi("fixture", async () => "fixture-token", fetcher);
  await expect(api.downloadEvidence("roster_meeting:⟨2fixture⟩")).rejects.toThrow("会议存证下载链接无效");
});

test("正式会议删除先请求确认凭证，再把凭证仅交回同一会议", async () => {
  const calls: string[] = [];
  const api = createRosterAdminApi("fixture", async () => "fixture", Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    if (calls.length === 1) return Response.json({ confirmation: "fixture-confirmation" });
    expect(JSON.parse(String(init?.body))).toEqual({ confirmation: "fixture-confirmation" });
    return new Response(null, { status: 204 });
  }, { preconnect: () => {} }));
  const id = "roster_meeting:example";
  await api.deleteEvidence(id, (await api.confirmDeletion(id)).confirmation);
  expect(calls).toEqual(["delete-confirmation", "delete"].map((operation) =>
    "/api/workspaces/fixture/roster-meetings/roster_meeting%3Aexample/evidence/" + operation));
});


test("关闭受理返回202时客户端保留处理中状态，完成返回204", async () => {
  let calls = 0;
  const api = createRosterAdminApi("fixture", async () => "fixture-token", Object.assign(async () => {
    calls++;
    return calls === 1 ? Response.json({ status: "processing" }, { status: 202 }) : new Response(null, { status: 204 });
  }, { preconnect: () => {} }));
  expect(await api.end("roster_meeting:fixture")).toBe("processing");
  expect(await api.end("roster_meeting:fixture")).toBe("closed");
  expect(meetingZh.rosterMeetingAdmin.sealing).toBe("正在封存");
});
