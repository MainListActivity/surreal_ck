import { describe, expect, mock, test } from "bun:test";
import { createStartupSession, startupDestination } from "./startup-workspace";

const alpha = { slug: "alpha", name: "Alpha", dbName: "ws_alpha", role: "admin", lastSelectedAt: null } as const;

describe("same-document callback handoff", () => {
  const origin = "https://app.example.test";
  test("only accepted workspace routes can receive the startup result", () => {
    expect(startupDestination("/", origin)).toEqual({ path: "/" });
    expect(startupDestination("/w/alpha/wb/synthetic?view=grid#cell", origin)).toEqual({
      path: "/w/alpha/wb/synthetic?view=grid#cell", slug: "alpha",
    });
    expect(startupDestination("/w/other/../alpha/wb/synthetic#grid cell", origin)).toEqual({
      path: "/w/alpha/wb/synthetic#grid%20cell", slug: "alpha",
    });
    for (const bad of ["//outside.example", "https://outside.example/", "/?invite=other", "/#invite", "/auth/login", "/auth/callback", "/ops", "/unknown", "/form"]) {
      expect(startupDestination(bad, origin)).toBeNull();
    }
  });
});

describe("pinned startup request", () => {
  test("one request and one read, pinned to the original session and target, no caching or cookies", async () => {
    const selected = { kind: "selected", target: alpha, ticket: null } as const;
    const fake = mock(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(selected));
    const session = createStartupSession(() => "session-a", fake as unknown as typeof fetch)!;
    const result = await session.request({ workspaceSlug: "alpha" });
    expect(result).toEqual(selected);
    if (result?.kind !== "selected") throw new Error("Missing startup choice");
    const read = session.handoff(result, "alpha", () => true);
    session.cancel(); // The callback is unmounted when App consumes the result.
    const [initial, repeated] = await Promise.all([read("alpha"), read("alpha")]);
    expect(initial).toEqual(selected);
    expect(repeated).toEqual({ kind: "failed", reason: "refresh-failed" });
    expect(fake).toHaveBeenCalledTimes(1);
    const [path, opts] = fake.mock.calls[0]!;
    expect(path).toBe("/api/session/startup-workspace");
    expect(opts).toMatchObject({
      cache: "no-store", method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { Authorization: "Bearer session-a" }, body: JSON.stringify({ workspaceSlug: "alpha" }),
    });
  });

  test("changing current account or workspace invalidates a pending outcome", async () => {
    let token = "session-a";
    const { promise, resolve } = Promise.withResolvers<Response>();
    const fetcher = (() => promise) as unknown as typeof fetch;
    const session = createStartupSession(() => token, fetcher)!;
    const result = session.request({});
    token = "session-b";
    resolve(Response.json({ kind: "choices", workspaces: [alpha] }));
    expect(await result).toEqual({ kind: "failed", reason: "refresh-failed" });
    const next = createStartupSession(() => token, fetcher)!;
    const proof = { kind: "selected", target: alpha, ticket: null } as const;
    expect(await next.handoff(proof, "alpha", () => true)("beta")).toEqual({ kind: "failed", reason: "refresh-failed" });
    expect(await next.handoff(proof, "alpha", () => false)("alpha")).toEqual({ kind: "failed", reason: "refresh-failed" });
  });

  test("401/403 and unknown result fail closed; only an absent route allows the old path", async () => {
    for (const [status, reason] of [[401, "refresh-failed"], [403, "forbidden"], [409, "forbidden"], [502, "error"]] as const) {
      const session = createStartupSession(() => "session-a",
        (async () => new Response("", { status })) as unknown as typeof fetch)!;
      expect(await session.request({})).toEqual({ kind: "failed", reason });
    }
    const interrupted = createStartupSession(() => "session-a",
      (() => Promise.reject(new TypeError("connection lost"))) as unknown as typeof fetch)!;
    expect(await interrupted.request({})).toEqual({ kind: "failed", reason: "error" });
    const absent = createStartupSession(() => "session-a",
      (async () => new Response("", { status: 404 })) as unknown as typeof fetch)!;
    expect(await absent.request({})).toBeUndefined();
  });

  test("concurrent initial request is not repeated; wrong response for this intent is rejected", async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    const fetcher = mock(() => promise);
    const session = createStartupSession(() => "session-a", fetcher as unknown as typeof fetch)!;
    const response = session.request({ workspaceSlug: "alpha" });
    expect(await session.request({ workspaceSlug: "alpha" })).toEqual({ kind: "failed", reason: "error" });
    resolve(Response.json({ kind: "choices", workspaces: [alpha] }));
    expect(await response).toEqual({ kind: "failed", reason: "error" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("retiring the callback generation aborts the outstanding list and never returns its rows", async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    let signal: AbortSignal | null | undefined;
    const fetcher = (_input: RequestInfo | URL, init?: RequestInit) => { signal = init?.signal; return promise; };
    const session = createStartupSession(() => "session-a", fetcher as typeof fetch)!;
    const result = session.request({});
    session.cancel();
    expect(signal?.aborted).toBe(true);
    // Even if a transport ignores cancellation and returns, the UI may not consume it.
    resolve(Response.json({ kind: "choices", workspaces: [alpha] }));
    expect(await result).toEqual({ kind: "failed", reason: "refresh-failed" });
  });
});

test("只读重查只接受目标行或空列表，不接受切库结果或别的行", async () => {
  for (const reply of [
    { kind: "choices", workspaces: [alpha, { ...alpha, slug: "beta" }] },
    { kind: "choices", workspaces: [{ ...alpha, slug: "beta" }] },
    { kind: "selected", target: alpha, ticket: null },
    { kind: "empty", canCreate: false },
  ]) {
    const session = createStartupSession(() => "fixture", (async () => Response.json(reply)) as typeof fetch)!;
    expect(await session.request({ recheckSlug: alpha.slug })).toEqual({ kind: "failed", reason: "error" });
  }
});

test("实际 15 秒截止只记一次且不重放；响应前、读正文时各按真实阶段入档", async () => {
  const { observeWorkspaceRequest } = await import("./workspace-request-observation");
  const group = await Promise.all([false, true].map(async gotHeaders => {
    const ends: import("@surreal-ck/shared/workspace-request-observation").WorkspaceEnd[] = [];
    let calls = 0;
    const fetcher = (_: RequestInfo | URL, opts?: RequestInit) => {
      calls++;
      const signal = opts!.signal!;
      if (!gotHeaders) return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Synthetic", "AbortError")), { once: true });
      });
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) { signal.addEventListener("abort", () => controller.error(new DOMException("Synthetic", "AbortError")), { once: true }); },
      })));
    };
    const session = createStartupSession(() => "synthetic", fetcher as typeof fetch,
      route => observeWorkspaceRequest(route, e => ends.push(e)))!;
    expect(await session.request({})).toEqual({ kind: "failed", reason: "error" });
    session.cancel("unmounted");
    return { calls, ends };
  }));
  expect(group[0]?.calls).toBe(1); expect(group[1]?.calls).toBe(1);
  expect(group[0]?.ends).toEqual([{ route: "startup", reason: "deadline", phase: "before_headers", wait: "ge14" }]);
  expect(group[1]?.ends).toEqual([{ route: "startup", reason: "deadline", phase: "after_headers", wait: "ge14" }]);
}, 22_000);

test("实际取消只读单行复核，重复点击未发请求，不伪记为 deadline", async () => {
  const { observeWorkspaceRequest } = await import("./workspace-request-observation");
  const ends: import("@surreal-ck/shared/workspace-request-observation").WorkspaceEnd[] = [];
  let calls = 0;
  const session = createStartupSession(() => "synthetic", ((_: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("Synthetic", "AbortError"))));
  }) as typeof fetch, route => observeWorkspaceRequest(route, e => ends.push(e)))!;
  const pending = session.request({ recheckSlug: "qa-fixture" });
  expect(await session.request({ recheckSlug: "qa-fixture" })).toEqual({ kind: "failed", reason: "error" });
  expect(ends).toHaveLength(0); expect(calls).toBe(1);
  session.cancel("superseded"); await pending;
  expect(ends).toEqual([{ route: "startup", reason: "superseded", phase: "before_headers", wait: "lt1" }]);
});
