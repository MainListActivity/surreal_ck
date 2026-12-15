import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { RecordId, type Surreal } from "surrealdb";
import type { AiContextSnapshot } from "@surreal-ck/shared";
import type { ResourceDTO, SearchResourcesRequest, SearchResourcesResponse } from "@surreal-ck/shared/dto";
import { createResearchAgent, makeResearchExecutor, type ResearchAnswerModel } from "./research-agent";
import { PLATFORM_FACET_SCOPE_QUERY } from "../../../src/research/platform-retrieval";
import type { ContentResearchWindow } from "../../../src/research/window";

const digest = createHash("sha256").update("第一条 合同自成立时生效。（CANARY-AUTHORIZED）").digest("hex");

/** 授权内语料：带唯一标记 CANARY-AUTHORIZED；授权外语料：CANARY-DENIED（绝不允许进入提示词/回答）。 */
const AUTH_QUOTE = "第一条 合同自成立时生效。（CANARY-AUTHORIZED）";
const PRIVATE_QUOTE = "法院认为解除通知到达后合同解除。（CANARY-PRIVATE）";

const emptyContext: AiContextSnapshot = {
  route: { screen: "home" },
  workbook: null,
  sheet: null,
  selectedRow: null,
  contextHint: "",
};

function fakeContentSession(): Pick<Surreal, "query"> {
  const query = (sql: string): Promise<unknown> => {
    if (sql === PLATFORM_FACET_SCOPE_QUERY) return Promise.resolve([[new RecordId("content_item", "i-auth")]]);
    if (sql.includes("content_search_facet")) {
      return Promise.resolve([[
        { id: "facet:a", version_id: "content_version:v-auth", public_id: "a-v1", title: "甲法", kind: "legislation", source_url: "https://example.invalid/a", version_label: "2026 修订", published_on: "2026-01-01", keyword_score: 2, item_id: "content_item:i-auth" },
        { id: "facet:b", version_id: "content_version:v-denied", public_id: "b-v1", title: "乙法", kind: "legislation", source_url: "https://example.invalid/b", version_label: null, published_on: "2026-01-02", keyword_score: 1, item_id: "content_item:i-denied" },
      ]]);
    }
    if (sql.includes("content_read_gate")) {
      return Promise.resolve([[
        { version: "content_version:v-auth", actions: ["browse", "search", "read", "cite"], ai_actions: ["research"], license_actions: ["browse", "search", "read", "cite", "research"] },
        // 授权外候选：无本人 gate —— fail closed（现实中库层也不会给这行）。
        { version: "content_version:v-denied", actions: [], ai_actions: [], license_actions: [] },
      ]]);
    }
    if (sql.includes("legal_article_version")) {
      return Promise.resolve([[{ local_key: "art-1", label: "第一条", body_text: AUTH_QUOTE, locator: { start: 0, end: 10, bodyDigest: digest } }]]);
    }
    if (sql.includes("content_citation")) return Promise.resolve([[]]);
    if (sql.includes("FROM content_version")) {
      return Promise.resolve([[{ id: "content_version:v-auth", item: "content_item:i-auth", public_id: "a-v1", title: "甲法", body_text: AUTH_QUOTE, body_sha256: digest, source_key: "s", source_url: "https://example.invalid/a" }]]);
    }
    return Promise.resolve([[]]);
  };
  return { query } as unknown as Pick<Surreal, "query">;
}

let closeCount = 0;
function readyWindow(): ContentResearchWindow {
  return {
    kind: "ready",
    session: fakeContentSession(),
    namespace: "main",
    database: "platform_content",
    entitlementRevision: "7",
    digest: "sha256:abc",
    leaseEndSeconds: Math.floor(Date.now() / 1000) + 600,
    close: () => {
      closeCount += 1;
      return Promise.resolve();
    },
  };
}

const privateResource: ResourceDTO = {
  id: "resource_item:r1",
  workspaceId: "workspace:demo",
  resourceType: "generic_note",
  title: "案件笔记",
  summary: "解除效力笔记",
  sourceUrl: "https://example.com/note",
  evidence: [
    { text: PRIVATE_QUOTE, sourceUrl: "https://example.com/note", sourceTitle: "笔记", capturedAt: "2026-05-11T08:00:00.000Z", order: 0 },
  ],
  tags: [],
  structuredPayload: {},
  quality: "user-confirmed",
  createdAt: "2026-05-11T08:00:00.000Z",
  updatedAt: "2026-05-11T08:00:00.000Z",
};

function hitResponse(status: "hit" | "candidates" = "hit"): SearchResourcesResponse {
  return {
    status,
    indexStatus: "index-disabled",
    queryText: "q",
    results: [{ resource: privateResource, score: status === "hit" ? 0.9 : 0.4, vectorScore: 0, keywordScore: 0.7, qualityScore: 1, recencyScore: 1 }],
  };
}

function executorWith(input: {
  window?: ContentResearchWindow | Error;
  search?: SearchResourcesResponse;
  model?: (prompt: string) => Promise<string> | string;
}) {
  const prompts: string[] = [];
  const model: ResearchAnswerModel = async (prompt) => {
    prompts.push(prompt);
    if (!input.model) return "根据证据 [1] 与 [2] 得出结论。";
    return await input.model(prompt);
  };
  const executor = makeResearchExecutor({
    resolveWorkspaceId: async () => "ws_demo",
    searchResources: (async () => input.search ?? {
      status: "miss",
      indexStatus: "index-disabled",
      queryText: "q",
      results: [],
    }) as unknown as (req: SearchResourcesRequest, session?: Surreal) => Promise<SearchResourcesResponse>,
    answerModel: model,
  });
  return { executor, prompts };
}

function run(executor: ReturnType<typeof makeResearchExecutor>, openContentSession?: () => Promise<ContentResearchWindow>) {
  return executor({
    taskText: "合同什么时候生效？",
    shared: { userContext: emptyContext, confirmed: {} },
    runId: "run-1",
    surrealSession: undefined,
    openContentSession,
  });
}

describe("legal research executor", () => {
  test("授权窗口在模型返回前到期时不输出或保存平台证据", async () => {
    const window = readyWindow();
    if (window.kind !== "ready") throw new Error("fixture");
    const { executor } = executorWith({ model: () => {
      window.leaseEndSeconds = 0;
      return "合同成立 [1]";
    } });
    const out = await run(executor, async () => window);
    expect(out.suspend?.kind).toBe("authorization_changed");
    expect(out.text).not.toContain("CANARY-AUTHORIZED");
    expect(out.citations).toBeUndefined();
  });
  test.skipIf(process.env.RUN_LIVE_RESEARCH_MODEL_TESTS !== "1")("真实模型只接收授权与私有证据片段", async () => {
    if (!process.env.AI_PROVIDER || !process.env.AI_MODEL || !process.env.AI_API_KEY) throw new Error("缺少真实模型配置");
    const agent = createResearchAgent({ provider: process.env.AI_PROVIDER, model: process.env.AI_MODEL,
      apiKey: process.env.AI_API_KEY, baseUrl: process.env.AI_BASE_URL });
    let received = "";
    let modelText = "";
    const { executor } = executorWith({ search: hitResponse(), model: async (prompt) => {
      received = prompt;
      try { modelText = (await agent.generate(prompt, { modelSettings: { maxOutputTokens: 500, temperature: 0 } })).text; }
      catch { throw new Error("真实模型调用失败（不输出配置或原始错误）"); }
      return modelText;
    } });
    const out = await run(executor, async () => readyWindow());
    expect(received).toContain("CANARY-AUTHORIZED");
    expect(received).toContain("CANARY-PRIVATE");
    expect(received).not.toContain("CANARY-DENIED");
    expect(modelText.length).toBeGreaterThan(0);
    expect(out.text).not.toContain("CANARY-DENIED");
    expect(JSON.stringify(out.citations)).not.toContain("CANARY-DENIED");
  }, 60_000);
  test("联合平台与私有材料：提示词只含登记证据，引用只含登记句柄，窗口用后即关", async () => {
    closeCount = 0;
    const { executor, prompts } = executorWith({
      window: readyWindow(),
      search: hitResponse(),
    });
    const out = await run(executor, () => Promise.resolve(readyWindow()));

    // 提示词：授权语料与私有材料都在；授权外唯一标记绝不出现。
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("CANARY-AUTHORIZED");
    expect(prompts[0]).toContain("CANARY-PRIVATE");
    expect(prompts[0]).not.toContain("CANARY-DENIED");

    // 回答文本：来源事实 / 用户材料 / 模型分析 三段区分；授权外内容不出现。
    expect(out.replyParts).toContainEqual({ code: "sourceFacts" });
    expect(out.replyParts).toContainEqual({ code: "workspaceMaterials" });
    expect(out.replyParts).toContainEqual({ code: "modelAnalysis" });
    expect(out.text).toContain("CANARY-AUTHORIZED");
    expect(out.text).not.toContain("CANARY-DENIED");

    // 引用快照：平台项带精确版本与定位。
    expect(out.citations).toHaveLength(2);
    const platform = out.citations!.find((c) => c.platformContent !== undefined);
    expect(platform).toMatchObject({
      resourceId: "content_item:i-auth",
      platformContent: {
        versionId: "content_version:v-auth",
        locator: { start: 0, end: AUTH_QUOTE.length, bodyDigest: digest },
      },
    });
    expect(out.suspend).toBeUndefined();
    expect(closeCount).toBe(1);
  });

  test("伪造句柄被后处理剔除并在覆盖说明中披露", async () => {
    const { executor, prompts } = executorWith({
      window: readyWindow(),
      model: () => "结论 [1]；伪造 [9]。",
    });
    const out = await run(executor, () => Promise.resolve(readyWindow()));
    expect(prompts[0]).toContain("[1]");
    expect(out.citations).toHaveLength(1);
    expect(out.citations![0]!.index).toBe(1);
    expect(out.replyParts).toContainEqual({ code: "forged", handle: 9 });
    expect(out.replyParts).toContainEqual({ code: "coverageDetails" });
    expect(out.text).not.toContain("伪造 [9]");
  });

  test("检索异常明确降级，私有检索失败也关闭已打开窗口", async () => {
    const { executor, prompts } = executorWith({ search: hitResponse() });
    const window = readyWindow();
    if (window.kind !== "ready") throw new Error("fixture");
    window.session = { query: async () => { throw new Error("internal-secret"); } } as unknown as Pick<Surreal, "query">;
    const out = await run(executor, async () => window);
    expect(prompts[0]).toContain("unavailable");
    expect(out.replyParts).toContainEqual({ code: "corpusUnavailable" });
    expect(out.text).not.toContain("internal-secret");

    closeCount = 0;
    const failing = makeResearchExecutor({
      resolveWorkspaceId: async () => "ws_demo",
      searchResources: async () => { throw new Error("private query failed"); },
      answerModel: async () => "unused",
    });
    await expect(run(failing, async () => readyWindow())).rejects.toThrow("private query failed");
    expect(closeCount).toBe(1);
  });

  test("平台不可用：降级为私有资料分析并显式标注 partial", async () => {
    const { executor, prompts } = executorWith({
      window: { kind: "unavailable", reason: "entitlement_absent" },
      search: hitResponse(),
    });
    const out = await run(executor, () => Promise.resolve({ kind: "unavailable", reason: "entitlement_absent" }));
    expect(prompts[0]).toContain("平台语料当前不可用（unavailable）");
    expect(prompts[0]).not.toContain("CANARY-AUTHORIZED");
    expect(out.replyParts).toContainEqual({ code: "coverageDetails" });
    expect(out.replyParts).toContainEqual({ code: "corpusUnavailable" });
    expect(out.text).toContain("CANARY-PRIVATE");
    expect(out.citations).toHaveLength(1);
    expect(out.citations![0]!.platformContent).toBeUndefined();
  });

  test("openContentSession 未注入：不做平台语料研究，私有材料继续可用", async () => {
    const { executor, prompts } = executorWith({ search: hitResponse() });
    const out = await run(executor);
    expect(prompts[0]).toContain("平台语料当前不可用（unavailable）");
    expect(out.replyParts).toContainEqual({ code: "corpusUnavailable" });
    expect(out.citations).toHaveLength(1);
  });

  test("openContentSession 抛错：按平台不可用降级，不中断 run", async () => {
    const { executor, prompts } = executorWith({
      window: new Error("window open failed"),
      search: hitResponse(),
    });
    const out = await run(executor, () => Promise.reject(new Error("window open failed")));
    expect(prompts[0]).toContain("平台语料当前不可用（unavailable）");
    expect(out.replyParts).toContainEqual({ code: "corpusUnavailable" });
  });

  test("双语料皆空：只说明缺口，不调用模型", async () => {
    const modelCalls: string[] = [];
    const executor = makeResearchExecutor({
      resolveWorkspaceId: async () => "ws_demo",
      searchResources: (async () => ({ status: "miss", indexStatus: "index-disabled", queryText: "q", results: [] })) as unknown as (req: SearchResourcesRequest, session?: Surreal) => Promise<SearchResourcesResponse>,
      answerModel: async (prompt) => {
        modelCalls.push(prompt);
        return "不应被调用";
      },
    });
    const out = await run(executor, () => Promise.resolve({ kind: "empty" }));
    expect(modelCalls).toHaveLength(0);
    expect(out.replyParts).toContainEqual({ code: "noEvidence" });
    expect(out.replyParts).toContainEqual({ code: "corpusEmpty" });
    expect(out.citations).toBeUndefined();
  });

  test("平台无证据 + 私有候选：挂起 payload 只含工作区资源，平台证据不进入挂起状态", async () => {
    const { executor } = executorWith({
      window: { kind: "unavailable", reason: "platform_error" },
      search: hitResponse("candidates"),
    });
    const out = await run(executor, () => Promise.resolve({ kind: "unavailable", reason: "platform_error" }));
    expect(out.suspend?.kind).toBe("resource-candidates");
    const candidates = (out.suspend as { candidates: Array<{ id: string }> }).candidates;
    expect(candidates.map((c) => c.id)).toEqual(["resource_item:r1"]);
  });

  test("模型失败：登记证据仍在，回答不含编造分析", async () => {
    const { executor } = executorWith({
      window: readyWindow(),
      model: () => {
        throw new Error("model down");
      },
    });
    const out = await run(executor, () => Promise.resolve(readyWindow()));
    expect(out.replyParts).toContainEqual({ code: "analysisUnavailable" });
    expect(out.citations).toHaveLength(1);
    expect(out.citations?.[0]?.index).toBe(1);
    expect(out.text).toContain("CANARY-AUTHORIZED");
  });
});


describe("LCA07 研究恢复重新鉴权（无缓存）", () => {
  const previous = { workspaceId: "ws_demo", kind: "ready" as const, revision: "7", digest: "sha256:abc", leaseEndSeconds: Date.now() / 1000 + 600 };
  for (const [name, expected, current] of [
    ["暂停降级", previous, { kind: "empty" }],
    ["权益到期", previous, { kind: "unavailable", reason: "entitlement_expired" }],
    ["移除成员", previous, { kind: "unavailable", reason: "member_removed" }],
    ["切换工作区", { ...previous, workspaceId: "ws_other" }, readyWindow()],
    ["旧 lease 到期", { ...previous, leaseEndSeconds: 0 }, readyWindow()],
    ["权益修订变化", { ...previous, revision: "6" }, readyWindow()],
  ] as const) {
    test(name + "：返回 authorization_changed，不读取旧平台证据或调用模型", async () => {
      const { executor, prompts } = executorWith({ search: hitResponse() });
      const out = await executor({ taskText: "合同", shared: { userContext: emptyContext, confirmed: {} },
        expectedAuthorization: expected, openContentSession: async () => current as ContentResearchWindow });
      expect(out.suspend?.kind).toBe("authorization_changed");
      expect(prompts).toEqual([]);
      expect(JSON.stringify(out)).not.toContain("CANARY-AUTHORIZED");
    });
  }
  test("许可撤回后相同 query 新窗口重读 gate；历史回答没有自动进入模型", async () => {
    const prompts: string[] = [];
    let revoked = false;
    const executor = makeResearchExecutor({ resolveWorkspaceId: async () => "ws_demo", searchResources: async () => hitResponse(),
      answerModel: async p => { prompts.push(p); return "当前证据 [1]"; } });
    const open = async (): Promise<ContentResearchWindow> => {
      const w = readyWindow();
      if (w.kind !== "ready") throw new Error("fixture");
      const original = w.session.query;
      w.session = { query: ((sql: string) => revoked && sql.includes("content_read_gate") ? Promise.resolve([[]]) : original(sql)) as Surreal["query"] };
      return w;
    };
    await run(executor, open);
    revoked = true;
    await run(executor, open);
    expect(prompts[0]).toContain("CANARY-AUTHORIZED");
    expect(prompts[1]).toContain("CANARY-PRIVATE");
    expect(prompts[1]).not.toContain("CANARY-AUTHORIZED");
  });
  test("所选私有材料用新调用者会话读明细；失效选择不得送入模型", async () => {
    const prompts: string[] = [];
    const executor = makeResearchExecutor({ resolveWorkspaceId: async () => "ws_demo", searchResources: async () => hitResponse("candidates"),
      loadResource: async () => { throw new Error("revoked/cross workspace"); }, answerModel: async p => { prompts.push(p); return ""; } });
    const out = await executor({ taskText: "合同", shared: { userContext: emptyContext, confirmed: {} }, selectedResourceIds: ["resource_item:revoked"],
      openContentSession: async () => ({ kind: "empty" }) });
    expect(out.suspend?.kind).toBe("authorization_changed");
    expect(prompts).toEqual([]);
  });
});
