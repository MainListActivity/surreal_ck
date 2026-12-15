import { describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { QueryError, RecordId, ValidationError } from "surrealdb";
import { createDefaultAiContextSnapshot, LegalRetrievalRequestSchema } from "@surreal-ck/shared";
import { makeResearchExecutor } from "../../ai/mastra/agents/research-agent";
import type { AppBindings } from "../hono-types";
import { createLegalContentRoutes } from "../routes/legal-content";
import { HttpError } from "../http-error";
import { isResearchQueryTimeout, researchQueryTimeoutStage, runResearchQuery } from "./retrieval-timeout";
import { PLATFORM_EVIDENCE_GATES_QUERY } from "./corpus-retrieval";
import { retrievePlatformCandidates, PLATFORM_FACET_SCOPE_QUERY, PLATFORM_KEYWORD_QUERY, PLATFORM_PROFILE_QUERY } from "./platform-retrieval";
import type { ContentResearchWindowReady } from "./window";

function timedOut() {
  return new QueryError({ kind: "Query", message: "isolated unsanitized timeout test sentinel",
    details: { kind: "TimedOut", details: { duration: { secs: 2, nanos: 0 } } } });
}

function ready(error: Error, close: () => void = () => {}): ContentResearchWindowReady {
  return {
    kind: "ready", session: { query: (() => Promise.reject(error)) as never }, namespace: "fixture",
    database: "content", entitlementRevision: "1", digest: "sha256:fixture",
    leaseEndSeconds: Math.floor(Date.now() / 1000) + 300, close: async () => { close(); },
  };
}

const requireUser = () => async (_c: unknown, next: () => Promise<void>) => { await next(); };
function legalRoute(openContentSession: NonNullable<Parameters<typeof createLegalContentRoutes>[0]["openContentSession"]>) {
  return new Hono<AppBindings>().onError((error, c) =>
    c.json({ code: error instanceof HttpError ? error.code : "internal" },
      error instanceof HttpError && error.status === 503 ? 503 : 500))
    .route("/", createLegalContentRoutes({ requireUser, openContentSession }));
}
const request = { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ query: "合成检索", mode: "keyword" }) };

describe("typed platform query deadline", () => {
  test("only the SDK's timeout is classified; validation, transaction conflict and raw message are not", () => {
    expect(isResearchQueryTimeout(timedOut())).toBe(true);
    expect(isResearchQueryTimeout(new QueryError({ kind: "Query", message: "timeout", details: { kind: "TransactionConflict" } }))).toBe(false);
    expect(isResearchQueryTimeout(new ValidationError({ kind: "Validation", message: "timeout" }))).toBe(false);
    expect(isResearchQueryTimeout(new Error("timeout"))).toBe(false);
  });

  test("tagged SQL deadline keeps only the known phase, never the driver exception", async () => {
    const raw = timedOut();
    const wrapped: unknown = await runResearchQuery("evidence_gate", () => Promise.reject(raw)).catch(error => error);
    expect(isResearchQueryTimeout(wrapped)).toBe(true);
    expect(researchQueryTimeoutStage(wrapped)).toBe("evidence_gate");
    expect(wrapped).toMatchObject({ message: "platform query timed out" });
    expect((wrapped as Error).cause).toBeUndefined();
    const other = new Error("transport failure");
    expect(await runResearchQuery("evidence_gate", () => Promise.reject(other)).catch(error => error)).toBe(other);
  });

  test("keyword timeout returns retryable 503, closes window, logs fixed category only", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    let closed = 0;
    try {
      const res = await legalRoute(async () => ready(timedOut(), () => { closed++; })).request("/api/legal/search", request);
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("3");
      expect(res.headers.has("Server-Timing")).toBe(false);
      expect(await res.json()).toEqual({ error: { code: "legal-search-timeout", message: "平台资料检索超时，请重试。" } });
      expect(closed).toBe(1);
      expect(info.mock.calls).toEqual([["[ai-research-window]", '{"reason":"platform_query_timeout","stage":"keyword_scope"}']]);
    } finally { info.mockRestore(); }
  });

  test("only authorized search success carries a content-free retrieval duration", async () => {
    const query = (() => Promise.resolve([[]])) as never;
    const res = await legalRoute(async () => ({ ...ready(timedOut()), session: { query } }))
      .request("/api/legal/search", request);
    expect(res.status).toBe(200);
    expect(res.headers.get("Server-Timing")).toMatch(/^legal_retrieval;dur=\d+\.\d$/);
    expect((await res.json()).items).toEqual([]);
  });

  test("unrelated errors and unavailable rights are not reported as timeouts", async () => {
    const err = await legalRoute(async () => ready(new Error("request failed; timeout is just a word")))
      .request("/api/legal/search", request);
    expect(err.status).toBe(500); expect(err.headers.has("Retry-After")).toBe(false);
    const rights = await legalRoute(async () => ({ kind: "unavailable", reason: "action_denied" }))
      .request("/api/legal/search", request);
    expect(await rights.json()).toEqual({ code: "content_authorization_unavailable" });
    expect(rights.headers.has("Retry-After")).toBe(false);
  });

  test("AI shows a timeout separate from rights; no evidence means no answer-model call", async () => {
    let answers = 0;
    const engine = makeResearchExecutor({
      resolveWorkspaceId: async () => "fixture_workspace",
      searchResources: async () => ({ status: "miss", indexStatus: "index-disabled", queryText: "", results: [] }),
      answerModel: async () => { answers++; return "unexpected"; },
    });
    const input = { taskText: "合成检索", shared: { userContext: createDefaultAiContextSnapshot(), confirmed: {} } };
    const result = await engine({ ...input, openContentSession: async () => ready(timedOut()) });
    expect(result.replyParts).toContainEqual({ code: "corpusTimedOut" });
    expect(result.replyParts).not.toContainEqual({ code: "corpusUnavailable" });
    expect(result.citations).toBeUndefined();
    const denied = await engine({ ...input, openContentSession: async () => ({ kind: "unavailable", reason: "action_denied" }) });
    expect(denied.replyParts).toContainEqual({ code: "corpusUnavailable" });
    expect(denied.replyParts).not.toContainEqual({ code: "corpusTimedOut" });
    const reverify = await engine({ ...input, expectedPlatformVersionIds: ["previous-version"],
      openContentSession: async () => ready(timedOut()) });
    expect(reverify.suspend).toMatchObject({ kind: "authorization_changed", retryCause: "platform_query_timeout" });
    expect(reverify.citations).toBeUndefined();
    expect(reverify.deliveryProof).toBeUndefined();
    expect(answers).toBe(0);
  });

  test("AI tags an evidence gate timeout after keyword success and does not start the answer model", async () => {
    let answers = 0;
    const engine = makeResearchExecutor({
      resolveWorkspaceId: async () => "fixture_workspace",
      searchResources: async () => ({ status: "miss", indexStatus: "index-disabled", queryText: "", results: [] }),
      answerModel: async () => { answers++; return "unexpected"; },
    });
    const query = ((sql: string) => {
      if (sql === PLATFORM_FACET_SCOPE_QUERY) return Promise.resolve([[new RecordId("content_item", "a")]]);
      if (sql === PLATFORM_KEYWORD_QUERY) return Promise.resolve([[{
        version_id: "content_version:a", public_id: "synthetic", item_id: "content_item:a", title: "合成资料",
        source_url: "https://example.invalid", keyword_score: 1,
      }]]);
      if (sql === PLATFORM_EVIDENCE_GATES_QUERY) return Promise.reject(timedOut());
      throw new Error("unexpected SQL phase");
    }) as never;
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await engine({ taskText: "合成检索",
        shared: { userContext: createDefaultAiContextSnapshot(), confirmed: {} },
        openContentSession: async () => ({ ...ready(timedOut()), session: { query } }),
      });
      expect(result.replyParts).toContainEqual({ code: "corpusTimedOut" });
      expect(result.citations).toBeUndefined();
      expect(answers).toBe(0);
      expect(info.mock.calls).toEqual([["[ai-research-window]", '{"reason":"platform_query_timeout","stage":"evidence_gate"}']]);
    } finally { info.mockRestore(); }
  });

  test("optional semantic timeout only degrades when authorized keyword results remain", async () => {
    const request = LegalRetrievalRequestSchema.parse({ query: "合成检索", mode: "hybrid" });
    const embeddingProvider = { embed: async (): Promise<number[]> => { throw new Error("fixture does not call provider"); } };
    function session(hit: boolean) {
      return { query: ((sql: string) => sql === PLATFORM_FACET_SCOPE_QUERY
        ? Promise.resolve([[new RecordId("content_item", "a")]]) : sql === PLATFORM_PROFILE_QUERY
          ? Promise.reject(timedOut()) : Promise.resolve([hit ? [{ version_id: "content_version:a", public_id: "synthetic",
          item_id: "content_item:a", title: "合成资料", source_url: "https://example.invalid", keyword_score: 1 }] : []])) as never };
    }
    await expect(retrievePlatformCandidates({ request, session: session(false), embeddingProvider }))
      .rejects.toMatchObject({ stage: "embedding_profile" });
    const fallback = await retrievePlatformCandidates({ request, session: session(true), embeddingProvider });
    expect(fallback.capability).toBe("keyword"); expect(fallback.items[0]?.publicId).toBe("synthetic");
    expect(fallback.notice).toContain("超时");
  });
});
