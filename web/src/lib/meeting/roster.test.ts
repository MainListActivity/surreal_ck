import { expect, spyOn, test } from "bun:test";
import {
  clearRosterInvitation, createPublicRosterApi, parseRosterInvitation, restoreRosterInvitation,
  rosterCheckLabel, rosterErrorText, rosterExitMessage, rosterPassSlot, rosterRequest, rosterVerifyMessage, RosterRequestError, saveRosterInvitation,
} from "./roster";

test("名册普通请求和流式下载默认至少等待 25 秒", async () => {
  const deadline = spyOn(AbortSignal, "timeout");
  const timer = spyOn(globalThis, "setTimeout");
  const fetcher = Object.assign(async () => new Response(), { preconnect: () => {} });
  try {
    await rosterRequest("/roster-meetings", { fetcher });
    await rosterRequest("/evidence/download", { fetcher, streaming: true });
    expect(deadline.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(25_000);
    expect(timer.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(25_000);
  } finally {
    deadline.mockRestore();
    timer.mockRestore();
  }
});

function tabStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value); },
    removeItem: (key) => { store.delete(key); },
  };
}

test("邀请链接读取校对方式，兼容旧链接和缺少凭证的地址", () => {
  const fragment = new URLSearchParams({ pass: "fixture-pass", check_label: "唯一识别码", check_mode: "suffix4" });
  const parsed = parseRosterInvitation(`#${fragment}`);
  expect(parsed).toEqual({ pass: "fixture-pass", checkLabel: "唯一识别码", checkMode: "suffix4" });
  expect(rosterCheckLabel(parsed.checkLabel, parsed.checkMode)).toBe("唯一识别码（后四位）");
  fragment.set("check_mode", "full");
  const full = parseRosterInvitation(`#${fragment}`);
  expect(rosterCheckLabel(full.checkLabel, full.checkMode)).toBe("唯一识别码（完整内容）");
  expect(rosterCheckLabel("证件号码后四位", "suffix4")).toBe("证件号码后四位");
  expect(parseRosterInvitation("#pass=legacy&check_mode=unknown").checkMode).toBeUndefined();
  expect(rosterCheckLabel("", parseRosterInvitation("").checkMode)).toBe("名册校对（如有要求）");
  expect(parseRosterInvitation("").pass).toBe("");
});

test("公开客户端同源使用 Cookie，不发送登录或数据库凭证", async () => {
  const seen: { input: unknown; init?: RequestInit }[] = [];
  const meetingId = "roster_meeting:a";
  const fetcher = Object.assign(async (input: unknown, init?: RequestInit) => {
    seen.push({ input, init });
    return Response.json({ meetingId, state: "waiting", title: "名册会议", name: "示例" });
  }, { preconnect: () => {} });
  const api = createPublicRosterApi(fetcher);
  expect((await api.verify("pass-fixture", "123456")).state).toBe("waiting");
  await api.session();
  await api.credentials();
  expect(seen.map(({ input, init }) => [input, init?.method])).toEqual([
    ["/api/meeting/roster/verify", "POST"], ["/api/meeting/roster/session", "GET"], ["/api/meeting/roster/credentials", "POST"],
  ]);
  expect(seen[0]?.init?.body).toBe(JSON.stringify({ pass: "pass-fixture", code: "123456" }));
  expect(new Headers(seen[1]?.init?.headers).get("X-Roster-Meeting")).toBe(encodeURIComponent(meetingId));
  for (const { init } of seen) {
    expect(init?.credentials).toBe("same-origin");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    expect(new Headers(init?.headers).get("X-Roster-Pass-Slot")).toMatch(/^[a-f0-9]{12}$/u);
  }
});

test("参会凭证状态查询独立于已核验的会话作用域，且不发送 Cookie", async () => {
  const requests: [string, RequestInit | undefined][] = [];
  const api = createPublicRosterApi(Object.assign(async (url: unknown, init?: RequestInit) => {
    requests.push([String(url), init]);
    return Response.json({ status: "closed", message: "本场债权人会议已结束，请使用最新场次参会链接" });
  }, { preconnect: () => {} }));
  expect(await api.passStatus("fixture.pass/+")).toMatchObject({ status: "closed" });
  const [url, init] = requests[0]!;
  expect(url).toBe("/api/meeting/roster/pass-status?pass=fixture.pass%2F%2B");
  expect(init).toMatchObject({ method: "GET", credentials: "omit", cache: "no-store" });
  expect(new Headers(init?.headers).has("X-Roster-Meeting")).toBe(false);
  await expect(api.polls()).rejects.toMatchObject({ status: 401 });
});

test("终止状态和核验错误文案不会暴露原因", async () => {
  expect(rosterExitMessage("waiting")).toBe("");
  expect(rosterExitMessage("admitted")).toBe("");
  expect(rosterExitMessage("replaced")).toBe("您的参会凭证已在其他设备登录，本端已下线");
  expect(rosterExitMessage("kicked")).toBe("您已被移出会议");
  expect(rosterExitMessage("revoked")).toBe("您已被移出会议");
  const api = createPublicRosterApi(Object.assign(async () => new Response("", { status: 429 }), { preconnect: () => {} }));
  await expect(api.verify("", "")).rejects.toMatchObject({ status: 429 });
  expect(rosterVerifyMessage(new RosterRequestError(429, ""))).toBe("尝试次数过多，请稍后再试");
  expect(rosterVerifyMessage(new RosterRequestError(401, "不应显示"))).toBe("无法验证参会凭证");
});

test("会话可一次恢复 Cookie 并获取表决，后续请求沿用本场作用域", async () => {
  const meetingId = "roster_meeting:a";
  const session = { meetingId, state: "admitted", title: "名册会议", name: "示例", polls: [] };
  const requests: [string, string | null][] = [];
  const api = createPublicRosterApi(Object.assign(async (url: unknown, init?: RequestInit) => {
    requests.push([String(url), new Headers(init?.headers).get("X-Roster-Meeting")]);
    return Response.json(session);
  }, { preconnect: () => {} }));
  expect(await api.session({ includePolls: true })).toEqual(session);
  await api.session({ includePolls: true });
  expect(requests).toEqual([
    ["/api/meeting/roster/session?include=polls", null],
    ["/api/meeting/roster/session?include=polls", encodeURIComponent(meetingId)],
  ]);
});

test("债权人通过原站的作用域 Cookie 换取流票据", async () => {
  const meetingId = "roster_meeting:⟨1fixture⟩";
  const ticket = { meetingId, streamToken: "fixture-ticket", expiresInSec: 60 };
  const api = createPublicRosterApi(Object.assign(async (url: unknown, init?: RequestInit) => {
    expect(url).toBe("/api/meeting/roster/stream-token");
    expect(init).toMatchObject({ method: "POST", credentials: "same-origin" });
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get("X-Roster-Meeting")).toBe(encodeURIComponent(meetingId));
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    return Response.json(ticket);
  }, { preconnect: () => {} }), meetingId);
  expect(await api.streamToken()).toEqual(ticket);
});

test("名册表决沿用 Cookie，并以 PDF 原样下载个人回执", async () => {
  const seen: { path: unknown; init?: RequestInit }[] = [];
  const meetingId = "roster_meeting:a";
  const ballot = { meetingId, option: "no", note: "保留意见", at: "2026-11-26T00:00:00Z", receiptNo: "VOT-A91B0000312D" };
  const api = createPublicRosterApi(Object.assign(async (path: unknown, init?: RequestInit) => {
    seen.push({ path, init });
    if (init?.method === "POST") return Response.json(ballot);
    if (String(path).includes("/receipt.pdf")) return new Response("%PDF", { headers: { "Content-Type": "application/pdf" } });
    return Response.json({ meetingId, polls: [] });
  }, { preconnect: () => {} }), meetingId);
  const vote = { option: "no", note: "保留意见", requestId: "4fede346-5465-4e77-826a-c697f7b76638" };
  expect(await api.polls()).toEqual([]);
  expect(await api.vote("poll:a/b", vote)).toEqual(ballot);
  const file = await api.receipt("poll:a/b");
  expect(file.type).toBe("application/pdf");
  expect(await file.text()).toBe("%PDF");
  expect(await (await api.receipt("poll:a/b", "en")).text()).toBe("%PDF");
  expect(seen.map(({ path, init }) => [path, init?.method])).toEqual([
    ["/api/meeting/roster/polls", "GET"],
    ["/api/meeting/roster/polls/poll%3Aa%2Fb/vote", "POST"],
    ["/api/meeting/roster/polls/poll%3Aa%2Fb/receipt.pdf", "GET"],
    ["/api/meeting/roster/polls/poll%3Aa%2Fb/receipt.pdf?lang=en", "GET"],
  ]);
  expect(seen[1]?.init?.body).toBe(JSON.stringify(vote));
  expect(seen[2]?.init?.credentials).toBe("include");
  for (const { init } of seen) expect(new Headers(init?.headers).has("Authorization")).toBe(false);
});

test("表决请求优先展示明确中文规则，对英文、网络错误及 5xx 使用兜底", () => {
  const fallback = "请先核对提交记录，请勿盲目重复点击提交。";
  for (const error of [new RosterRequestError(409, "Transaction conflict"),
    new RosterRequestError(503, "暂不可用"), new TypeError("Failed to fetch")]) {
    expect(rosterErrorText(error, fallback)).toBe(fallback);
  }
  expect(rosterErrorText(new RosterRequestError(409, "表决已截止"), fallback)).toBe("表决已截止");
});

test("两场会议的客户端实例分别绑定会话、轮询、投票及媒体请求，刷新仍使用原场次", async () => {
  const first = "roster_meeting:⟨1fixture⟩";
  const second = "roster_meeting:meetingB";
  const vote = { option: "yes" };
  const calls: string[] = [];
  let sharedMeeting = "";
  let forceOtherMeeting = false;
  const fetcher = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const scoped = new Headers(init?.headers).get("X-Roster-Meeting");
    if (path.endsWith("/verify")) {
      expect(scoped).toBeNull();
      sharedMeeting = init?.body === JSON.stringify({ pass: "first", code: "123456" }) ? first : second;
    }
    const meetingId = forceOtherMeeting ? second : scoped ? decodeURIComponent(scoped) : sharedMeeting;
    calls.push(`${path.split("/").at(-1)}|${meetingId}`);
    if (path.endsWith("/polls")) return Response.json({ meetingId, polls: [{ title: meetingId }] });
    if (path.endsWith("/vote")) return Response.json({ meetingId, option: vote.option, note: meetingId });
    if (path.endsWith("/receipt.pdf")) return new Response(meetingId);
    if (path.endsWith("/raise-hand")) return new Response(null, { status: 204 });
    if (path.endsWith("/credentials")) return Response.json({ meetingId, url: meetingId });
    return Response.json({ meetingId, state: "admitted", title: meetingId, name: "示例" });
  }, { preconnect: () => {} });
  const a = createPublicRosterApi(fetcher);
  const b = createPublicRosterApi(fetcher);
  const aSession = await a.verify("first", "123456");
  await b.verify("second", "123456");
  expect(sharedMeeting).toBe(second);
  const restoredA = createPublicRosterApi(fetcher, aSession.meetingId);
  const restoredB = createPublicRosterApi(fetcher);
  for (const [api, expected] of [[a, first], [b, second], [restoredA, first], [restoredB, second]] as const) {
    expect((await api.session()).meetingId).toBe(expected);
    expect((await api.polls()).map(({ title }) => title)).toEqual([expected]);
    expect((await api.vote("poll:fixture", vote)).note).toBe(expected);
    expect((await api.credentials()).url).toBe(expected);
    await api.raiseHand();
    expect(calls.at(-1)).toBe(`raise-hand|${expected}`);
    expect(await (await api.receipt("poll:fixture")).text()).toBe(expected);
  }
  forceOtherMeeting = true;
  for (const request of [() => a.session(), () => a.polls(), () => a.vote("poll:fixture", vote), () => a.credentials()]) {
    await expect(request()).rejects.toThrow("会议响应与本标签页不一致");
  }
  forceOtherMeeting = false;
  expect((await a.session()).meetingId).toBe(first);
});

test("会话凭证在当前标签页恢复，重新打开同一链接保留场次，不同凭证重新核验", () => {
  const storage = tabStorage();
  const meetingId = "roster_meeting:A";
  const empty = parseRosterInvitation("");
  const first = { pass: crypto.randomUUID(), checkLabel: "唯一识别码", checkMode: "suffix4" as const };
  const second = { ...first, pass: crypto.randomUUID() };
  const slot = rosterPassSlot(first.pass);
  expect(slot).toMatch(/^[a-f0-9]{12}$/u);
  expect(rosterPassSlot(second.pass)).not.toBe(slot);
  expect(restoreRosterInvitation(storage, first)).toMatchObject({ ...first, slot, meetingId: undefined });
  expect(restoreRosterInvitation(storage, empty)).toMatchObject({ ...first, slot, meetingId: undefined });
  saveRosterInvitation(storage, first, meetingId);
  expect(restoreRosterInvitation(storage, empty)).toMatchObject({ ...first, slot, meetingId });
  expect(restoreRosterInvitation(storage, first)).toMatchObject({ ...first, slot, meetingId });
  expect(restoreRosterInvitation(storage, second)).toMatchObject({ ...second, meetingId: undefined });
  expect(restoreRosterInvitation(storage, empty)).toMatchObject({ ...second, meetingId: undefined });
  expect(restoreRosterInvitation(tabStorage(), empty).meetingId).toBeUndefined();
  storage.setItem(`roster-meeting-invitation:${meetingId}`, JSON.stringify({ ...first, meetingId, slot: rosterPassSlot(second.pass) }));
  expect(restoreRosterInvitation(storage, first).meetingId).toBeUndefined();
  clearRosterInvitation(storage, meetingId);
  expect(restoreRosterInvitation(storage, empty)).toMatchObject({ pass: "", meetingId: undefined });
});

test("四个同场参会客户端刷新后仍全程使用各自的槽位", async () => {
  const meetingId = "roster_meeting:⟨1fixture⟩";
  const identities = new Map<string, string>();
  const fetcher = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const headers = new Headers(init?.headers);
    const slot = headers.get("X-Roster-Pass-Slot") ?? "";
    expect(slot).toMatch(/^[a-f0-9]{12}$/u);
    if (path.endsWith("/verify")) {
      const { pass, check } = JSON.parse(String(init?.body)) as { pass: string; check: string };
      expect(slot).toBe(rosterPassSlot(pass));
      identities.set(slot, check);
    } else {
      expect(headers.get("X-Roster-Meeting")).toBe(encodeURIComponent(meetingId));
    }
    const identityHint = identities.get(slot);
    if (path.endsWith("/receipt.pdf")) return new Response(identityHint);
    if (path.endsWith("/raise-hand")) return new Response(null, { status: 204 });
    return Response.json({
      meetingId, identityHint, state: "admitted", polls: [{ title: identityHint }],
      statements: [{ identity_hint: identityHint }], statement: { identity_hint: identityHint },
      note: identityHint, url: identityHint, streamToken: identityHint,
    });
  }, { preconnect: () => {} });
  const tabs = await Promise.all(["尾号 1001", "尾号 2002", "尾号 3003", "尾号 4004"].map(async (hint) => {
    const storage = tabStorage();
    const parsed = parseRosterInvitation("#" + new URLSearchParams({ pass: crypto.randomUUID() }));
    const api = createPublicRosterApi(fetcher);
    const session = await api.verify(parsed.pass, "", hint);
    saveRosterInvitation(storage, parsed, session.meetingId);
    return { storage, parsed, hint };
  }));
  expect(identities.size).toBe(4);
  for (const [index, { storage, parsed, hint }] of tabs.entries()) {
    // 两种刷新入口分别覆盖浏览器移除 hash 和重新从专属链接进入。
    const restored = restoreRosterInvitation(storage, index % 2 ? parsed : parseRosterInvitation(""));
    const api = createPublicRosterApi(fetcher, restored.meetingId, restored.slot);
    expect((await api.session({ includePolls: true })).identityHint).toBe(hint);
    expect((await api.polls())[0]?.title).toBe(hint);
    expect((await api.vote("poll:fixture", { option: "yes" })).note).toBe(hint);
    expect((await api.credentials()).url).toBe(hint);
    await api.raiseHand();
    expect((await api.streamToken()).streamToken).toBe(hint);
    expect((await api.statements())[0]?.identity_hint).toBe(hint);
    expect((await api.submitStatement({ kind: "question", content: "会议提问" })).statement.identity_hint).toBe(hint);
    expect(await (await api.receipt("poll:fixture")).text()).toBe(hint);
  }
});

test("参会端书面发言/提问接口沿用本场作用域与 Cookie", async () => {
  const seen: { url: string; method?: string; body?: string; hasAuth: boolean }[] = [];
  const meetingId = "roster_meeting:a";
  const statement = {
    id: "roster_meeting_statement:1",
    kind: "question",
    content: "请问管理人抵押权优先范围？",
    attendee_name: "张三",
    identity_hint: "尾号 1234",
    created_at: "2026-12-01T02:00:00Z",
  };
  const api = createPublicRosterApi(Object.assign(async (url: unknown, init?: RequestInit) => {
    seen.push({
      url: String(url),
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      hasAuth: new Headers(init?.headers).has("Authorization"),
    });
    return Response.json(init?.method === "POST"
      ? { meetingId, statement }
      : { meetingId, statements: [statement] });
  }, { preconnect: () => {} }), meetingId);

  expect(await api.statements()).toEqual([statement]);
  expect((await api.submitStatement({ kind: "question", content: statement.content })).statement).toEqual(statement);
  expect(seen.map((s) => [s.url, s.method, s.hasAuth])).toEqual([
    ["/api/meeting/roster/statements", "GET", false],
    ["/api/meeting/roster/statements", "POST", false],
  ]);
});

test("结束场次的核验提示引导参会人使用最新链接", () => {
  expect(rosterVerifyMessage(new RosterRequestError(410, "closed", "meeting_closed")))
    .toBe("本场债权人会议已结束，请使用最新场次参会链接");
});
