import { describe, expect, test } from "bun:test";
import type { AiContextSnapshot } from "@surreal-ck/shared";
import type { ResourceDTO } from "@surreal-ck/shared/dto";
import {
  answerSelectedResourceIds,
  createResourceCitationAnswer,
  createResourceDraftFromEvidence,
  makeResourceRetrievalExecutor,
  orderCitationsForEvidence,
} from "./resource-agent";

const emptyContext: AiContextSnapshot = {
  route: { screen: "home" },
  workbook: null,
  sheet: null,
  selectedRow: null,
  contextHint: "",
};

const resource: ResourceDTO = {
  id: "resource_item:r1",
  workspaceId: "workspace:demo",
  resourceType: "generic_note",
  title: "设备故障案例",
  summary: "巡检记录显示故障由过载引起。",
  sourceUrl: "https://example.com/case",
  sourceTitle: "案例来源",
  evidence: [
    {
      text: "解除通知到达相对方后产生解除效力。",
      sourceUrl: "https://example.com/case",
      sourceTitle: "案例来源",
      capturedAt: "2026-05-11T08:00:00.000Z",
      order: 0,
    },
  ],
  tags: ["设备"],
  structuredPayload: {},
  quality: "user-confirmed",
  createdBy: "app_user:u1",
  createdAt: "2026-05-11T08:00:00.000Z",
  updatedAt: "2026-05-11T08:00:00.000Z",
};

describe("resource retrieval executor", () => {
  test("平台证据优先展示已核验引用并保持同状态原始顺序", () => {
    const ordered = orderCitationsForEvidence([
      { id: "u1", resolution: "unresolved" as const },
      { id: "a1", resolution: "ambiguous" as const },
      { id: "v1", resolution: "verified" as const },
      { id: "p1", resolution: "proposed" as const },
      { id: "v2", resolution: "verified" as const },
    ]);
    expect(ordered.map((item) => item.id)).toEqual(["v1", "v2", "p1", "a1", "u1"]);
  });

  test("高置信命中时生成带文本引用和结构化 citations 的回答", async () => {
    const answer = createResourceCitationAnswer({
      question: "查找设备故障案例",
      resources: [resource],
    });

    expect(answer.text).toContain("[1]");
    expect(answer.citations).toEqual([
      {
        index: 1,
        resourceId: "resource_item:r1",
        title: "设备故障案例",
        sourceUrl: "https://example.com/case",
        evidence: [{ order: 0, text: "解除通知到达相对方后产生解除效力。" }],
      },
    ]);
  });

  test("executor 高置信 hit 直接返回 citation answer", async () => {
    const executor = makeResourceRetrievalExecutor({
      resolveWorkspaceId: async () => "workspace:demo",
      searchResources: async () => ({
        status: "hit",
        indexStatus: "ready",
        queryText: "查找设备故障案例",
        results: [{
          resource,
          score: 0.92,
          vectorScore: 0.8,
          keywordScore: 0.6,
          qualityScore: 1,
          recencyScore: 1,
        }],
      }),
    });

    const out = await executor({
      taskText: "查找设备故障案例",
      shared: { userContext: emptyContext, confirmed: {} },
      runId: "run-1",
    });

    expect(out.text).toContain("[1]");
    expect(out.citations?.[0]?.resourceId).toBe("resource_item:r1");
    expect(out.suspend).toBeUndefined();
  });

  test("executor 中置信 candidates 返回资源候选 suspend payload", async () => {
    const executor = makeResourceRetrievalExecutor({
      resolveWorkspaceId: async () => "workspace:demo",
      searchResources: async () => ({
        status: "candidates",
        indexStatus: "ready",
        queryText: "查找设备故障案例",
        results: [{
          resource,
          score: 0.42,
          vectorScore: 0.4,
          keywordScore: 0.3,
          qualityScore: 1,
          recencyScore: 1,
        }],
      }),
    });

    const out = await executor({
      taskText: "查找设备故障案例",
      shared: { userContext: emptyContext, confirmed: {} },
      runId: "run-1",
    });

    expect(out.suspend).toEqual({
      kind: "resource-candidates",
      candidates: [{
        id: "resource_item:r1",
        label: "设备故障案例",
        summary: "巡检记录显示故障由过载引起。",
        score: 0.42,
        resourceType: "generic_note",
        sourceUrl: "https://example.com/case",
      }],
    });
    expect(out.citations).toBeUndefined();
  });

  test("executor 对索引不可用状态给出明确说明", async () => {
    const executor = makeResourceRetrievalExecutor({
      resolveWorkspaceId: async () => "workspace:demo",
      searchResources: async () => ({
        status: "miss",
        indexStatus: "index-error",
        queryText: "查找设备故障案例",
        results: [],
      }),
    });

    const out = await executor({
      taskText: "查找设备故障案例",
      shared: { userContext: emptyContext, confirmed: {} },
      runId: "run-1",
    });

    expect(out.replyParts).toContainEqual({ code: "indexError" });
    expect(out.replyParts).toContainEqual({ code: "corpusUnavailable" });
    expect(out.suspend).toBeUndefined();
  });

  test("executor 低置信 miss 创建 research session 并进入 manual research suspend", async () => {
    const created: Array<{ workspaceId: string; query: string; resourceType: string; originatingRunId?: string }> = [];
    const executor = makeResourceRetrievalExecutor({
      resolveWorkspaceId: async () => "workspace:demo",
      searchResources: async () => ({
        status: "miss",
        indexStatus: "ready",
        queryText: "查找设备故障案例",
        results: [],
      }),
      createResearchSession: async (req) => {
        created.push(req);
        return {
          session: {
            id: "research_session:s1",
            workspaceId: req.workspaceId,
            query: req.query,
            context: req.context ?? {},
            resourceType: req.resourceType,
            status: "open",
            resourceIds: [],
            createdBy: "app_user:u1",
            createdAt: "2026-05-11T08:00:00.000Z",
            updatedAt: "2026-05-11T08:00:00.000Z",
          },
        };
      },
    });

    const out = await executor({
      taskText: "查找设备故障案例",
      shared: { userContext: emptyContext, confirmed: {} },
      runId: "run-1",
    });

    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      workspaceId: "workspace:demo",
      query: "查找设备故障案例",
      resourceType: "generic_note",
      originatingRunId: "run-1",
    });
    expect(out.suspend).toEqual({
      kind: "manual-research",
      sessionId: "research_session:s1",
      workspaceId: "workspace:demo",
      query: "查找设备故障案例",
      resourceType: "generic_note",
    });
  });

  test("workspace miss 后检索平台已发布内容库，并保留引用正文", async () => {
    let researchCreated = false;
    const executor = makeResourceRetrievalExecutor({
      resolveWorkspaceId: async () => "workspace:demo",
      searchResources: async () => ({
        status: "miss",
        indexStatus: "ready",
        queryText: "著作权法第十条案例",
        results: [],
      }),
      searchPlatformContent: async () => ({
        items: [{
          itemId: "content_item:case-269",
          kind: "judicial_document",
          title: "指导案例269号",
          version: {
            versionId: "content_version:case-269-v1",
            versionLabel: "v1",
            sourceKey: "court.gov.cn.guiding-cases",
            sourceUrl: "https://www.court.gov.cn/zixun/xiangqing/000.html",
            publishedAt: "2026-09-16T00:00:00.000Z",
            updatedAt: null,
            bodyBytes: 1000,
            publicationStatus: "published",
          },
          judgment: {
            caseNumber: "（2024）最高法知民终269号",
            court: "最高人民法院",
            citations: [{
              localCitationKey: "citation-1",
              relationKind: "explicit_citation",
              speaker: "court",
              quotedText: "依照著作权法第十条处理。",
              locator: { start: 0, end: 12, bodyDigest: "a".repeat(64), sourceLocator: null },
              rawLawName: "中华人民共和国著作权法",
              rawArticleLabel: "第十条",
              resolution: "unresolved",
              candidates: [],
              treatment: "applies",
              treatmentEvidence: null,
            }],
          },
          bodyText: "裁判正文",
        }],
        nextCursor: null,
      }),
      createResearchSession: async () => {
        researchCreated = true;
        throw new Error("不应创建人工检索会话");
      },
    });

    const out = await executor({
      taskText: "著作权法第十条案例",
      shared: { userContext: emptyContext, confirmed: {} },
      runId: "run-legal",
    });

    expect(researchCreated).toBe(false);
    expect(out.suspend).toBeUndefined();
    expect(out.replyParts).toContainEqual({ code: "selectedResourceCount", count: 1 });
    expect(out.citations?.[0]?.sourceUrl).toContain("court.gov.cn");
    expect(out.citations?.[0]?.evidence[0]?.text).not.toContain("所引版本尚未绑定");
    expect(out.citations?.[0]?.evidence[0]?.text).not.toContain("unresolved");
    expect(out.citations?.[0]?.platformContent).toEqual({
      itemId: "content_item:case-269",
      versionId: "content_version:case-269-v1",
      sourceKey: "court.gov.cn.guiding-cases",
      locator: { start: 0, end: 12, bodyDigest: "a".repeat(64) },
    });
  });

  test("executor 把调用者 surrealSession 透传给 deps；默认 resolveWorkspaceId 用 session::db()", async () => {
    const sessionQueries: string[] = [];
    const fakeSession = {
      async query(sql: string) {
        sessionQueries.push(sql);
        return ["ws_demo_db"];
      },
    } as unknown as import("surrealdb").Surreal;

    const seenSessions: unknown[] = [];
    const executor = makeResourceRetrievalExecutor({
      searchResources: async (req, session) => {
        seenSessions.push(session);
        expect(req.workspaceId).toBe("ws_demo_db");
        return { status: "miss", indexStatus: "index-disabled", queryText: req.query, results: [] };
      },
      createResearchSession: async (req, session) => {
        seenSessions.push(session);
        return {
          session: {
            id: "research_session:s1",
            query: req.query,
            resourceType: req.resourceType,
          },
        };
      },
    });

    const out = await executor({
      taskText: "查找设备故障案例",
      shared: { userContext: emptyContext, confirmed: {} },
      runId: "run-1",
      surrealSession: fakeSession,
    });

    expect(sessionQueries.some((sql) => sql.includes("session::db"))).toBe(true);
    expect(seenSessions).toEqual([fakeSession, fakeSession]);
    expect(out.suspend).toMatchObject({ kind: "manual-research", workspaceId: "ws_demo_db" });
  });

  test("resource-agent 不再 import legacy 模块（RR-014 收口卫兵）", async () => {
    const source = await Bun.file(new URL("./resource-agent.ts", import.meta.url)).text();
    expect(source).not.toContain("legacy");
  });

  test("answerSelectedResourceIds 只接收 resourceIds 并回查资源详情生成回答", async () => {
    const seenIds: string[] = [];
    const answer = await answerSelectedResourceIds({
      question: "查找设备故障案例",
      resourceIds: ["resource_item:r1"],
      getResourceDetail: async ({ resourceId }) => {
        seenIds.push(resourceId);
        return { resource };
      },
    });

    expect(seenIds).toEqual(["resource_item:r1"]);
    expect(answer.text).toContain("[1]");
    expect(answer.citations[0]?.resourceId).toBe("resource_item:r1");
  });

  test("createResourceDraftFromEvidence 根据证据篮生成 resource draft", () => {
    const draft = createResourceDraftFromEvidence({
      workspaceId: "workspace:demo",
      resourceType: "generic_note",
      evidence: resource.evidence,
    });

    expect(draft).toMatchObject({
      workspaceId: "workspace:demo",
      resourceType: "generic_note",
      title: "案例来源",
      summary: "解除通知到达相对方后产生解除效力。",
      sourceUrl: "https://example.com/case",
      sourceTitle: "案例来源",
      structuredPayload: {},
      quality: "ai-draft",
    });
    expect(draft.evidence).toEqual(resource.evidence);
  });

  test("createResourceDraftFromEvidence 将证据篮映射为 web_article 草稿字段", () => {
    const draft = createResourceDraftFromEvidence({
      workspaceId: "workspace:demo",
      resourceType: "web_article",
      evidence: resource.evidence,
    });

    expect(draft).toMatchObject({
      workspaceId: "workspace:demo",
      resourceType: "web_article",
      title: "案例来源",
      summary: "解除通知到达相对方后产生解除效力。",
      sourceUrl: "https://example.com/case",
      sourceTitle: "案例来源",
      structuredPayload: {
        siteName: "案例来源",
      },
      quality: "ai-draft",
    });
  });
});
