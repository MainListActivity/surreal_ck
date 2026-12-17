import { describe, expect, spyOn, test } from "bun:test";
import { createContentResearchSessionFactory } from "./window";
import type { ContentReaderError, ContentSearchExchangeSuccess } from "@surreal-ck/shared";
import { logContentResearchUnavailable } from "./window-diagnostic";
import { ContentSearchPhaseError } from "../content/search-exchange";

const caller = {
  subject: "human-1",
  email: "human@example.com",
  raw: { db: "ws_demo", exp: Math.floor(Date.now() / 1000) + 600 } as Record<string, unknown>,
  rawToken: "caller-token",
};

function readyExchange(): ContentSearchExchangeSuccess {
  return {
    status: "ready",
    contractId: "content_reader.v1",
    tokenType: "Bearer",
    accessToken: "lease-token",
    expiresInSeconds: 600,
    namespace: "main",
    database: "platform_content",
    workspaceId: "ws_demo",
    entitlementRevision: "7",
    digest: "sha256:abc",
    leaseEndSeconds: Math.floor(Date.now() / 1000) + 600,
  };
}

describe("createContentResearchSessionFactory", () => {
  test("ready：租约 token 在服务端建立会话并绑定权益修订", async () => {
    const connected: Array<{ url: string; namespace?: string; database?: string; token?: string }> = [];
    const closed: string[] = [];
    const factory = createContentResearchSessionFactory({
      searchExchange: (async () => readyExchange()) as never,
      openSession: () => ({
        connect(url: string, options: { namespace?: string; database?: string }) {
          connected.push({ url, ...options });
          return Promise.resolve();
        },
        authenticate(token: string) {
          connected[connected.length - 1]!.token = token;
          return Promise.resolve();
        },
        close() {
          closed.push("session");
          return Promise.resolve();
        },
        query: (() => Promise.resolve([[]])) as never,
      }),
    });

    const window = await factory(caller);
    expect(window.kind).toBe("ready");
    if (window.kind !== "ready") return;
    expect(window.entitlementRevision).toBe("7");
    expect(window.digest).toBe("sha256:abc");
    expect(connected[0]).toMatchObject({ token: "lease-token" });
    expect(connected[0]).not.toHaveProperty("namespace");
    expect(connected[0]).not.toHaveProperty("database");
    await window.close();
    expect(closed).toEqual(["session"]);
  });

  test("exchange 拒绝（无授权/无成员等）归一为 unavailable", async () => {
    const factory = createContentResearchSessionFactory({
      searchExchange: (async () => ({ ok: false, error: "entitlement_absent" })) as never,
    });
    const window = await factory(caller);
    expect(window).toEqual({ kind: "unavailable", reason: "entitlement_absent" });
  });

  test("exchange empty（无可授权集合）保持 empty 状态", async () => {
    const factory = createContentResearchSessionFactory({
      searchExchange: (async () => ({ status: "empty" })) as never,
    });
    const window = await factory(caller);
    expect(window).toEqual({ kind: "empty" });
  });

  test("生产日志只有固定 reason，区分换票、connect、authenticate 与拒绝", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    const error = new Error("do-not-record-query-text-or-ticket");
    const session = (failed: "connect" | "authenticate") => ({
      connect: async () => { if (failed === "connect") throw error; },
      authenticate: async () => { if (failed === "authenticate") throw error; },
      close: async () => {},
      query: (() => Promise.resolve([[]])) as never,
    });
    try {
      const siteUnavailable = createContentResearchSessionFactory({ searchExchange: async () => { throw error; } });
      const projectionFailed = createContentResearchSessionFactory({
        searchExchange: async () => { throw new ContentSearchPhaseError("projection_write_failed"); },
      });
      const refused = createContentResearchSessionFactory({
        searchExchange: async () => ({ ok: false, error: "entitlement_absent", idpError: "invalid_grant" }),
      });
      const auth = createContentResearchSessionFactory({ searchExchange: async () => readyExchange(), openSession: () => session("authenticate") });
      const connect = createContentResearchSessionFactory({ searchExchange: async () => readyExchange(), openSession: () => session("connect") });
      await siteUnavailable(caller);
      await refused(caller);
      await projectionFailed(caller);
      await auth(caller);
      await connect(caller);
      logContentResearchUnavailable(error.message as ContentReaderError);
      expect(info.mock.calls).toEqual([
        ["[ai-research-window]", '{"reason":"search_exchange_failed"}'],
        ["[ai-research-window]", '{"reason":"entitlement_absent"}'],
        ["[ai-research-window]", '{"reason":"projection_write_failed"}'],
        ["[ai-research-window]", '{"reason":"reader_authenticate_failed"}'],
        ["[ai-research-window]", '{"reason":"reader_connect_failed"}'],
        ["[ai-research-window]", '{"reason":"platform_error"}'],
      ]);
    } finally { info.mockRestore(); }
  });

  test("exchange 抛错或连接失败都是 platform_error，不外泄细节", async () => {
    const throwing = createContentResearchSessionFactory({
      searchExchange: (async () => {
        throw new Error("projection detail leak");
      }) as never,
    });
    expect(await throwing(caller)).toEqual({ kind: "unavailable", reason: "platform_error" });

    const connectFail = createContentResearchSessionFactory({
      searchExchange: (async () => readyExchange()) as never,
      openSession: () => ({
        connect: () => Promise.reject(new Error("connect refused")),
        authenticate: () => Promise.resolve(),
        close: () => Promise.resolve(),
        query: (() => Promise.resolve([[]])) as never,
      }),
    });
    expect(await connectFail(caller)).toEqual({ kind: "unavailable", reason: "platform_error" });
  });
});
