import { describe, expect, test } from "bun:test";
import type { AiSettings } from "./model-config";

const fakeSettings: AiSettings = {
  provider: "openai",
  model: "gpt-4o-mini",
  apiFormat: "openai-compatible",
  apiKey: "placeholder-key",
  secretConfigured: true,
};

describe("dashboard agent", () => {
  test("createDashboardAgent 工厂存在并返回 Agent", async () => {
    const mod = await import("./dashboard-agent");
    expect(typeof mod.createDashboardAgent).toBe("function");
    expect(typeof mod.DASHBOARD_AGENT_ID).toBe("string");
    const agent = mod.createDashboardAgent(fakeSettings);
    expect(typeof agent.generate).toBe("function");
  });

  test("dashboard agent 注册 schema 检查与草稿生成工具", async () => {
    const { DASHBOARD_TOOLS } = await import("./dashboard-agent");
    expect(Object.keys(DASHBOARD_TOOLS).sort()).toEqual(["generateDashboardDraft", "inspectSchema"]);
  });

  test("dashboard system prompt 不包含其它领域关键字", async () => {
    const { DASHBOARD_INSTRUCTIONS } = await import("./dashboard-agent");
    expect(DASHBOARD_INSTRUCTIONS).not.toContain("navigate");
    expect(DASHBOARD_INSTRUCTIONS).not.toContain("searchWorkbook");
  });
});

describe("row-analysis agent", () => {
  test("createRowAnalysisAgent 工厂存在", async () => {
    const mod = await import("./row-analysis-agent");
    expect(typeof mod.createRowAnalysisAgent).toBe("function");
    expect(typeof mod.ROW_ANALYSIS_AGENT_ID).toBe("string");
  });

  test("row-analysis agent 注册行分析工具", async () => {
    const { ROW_ANALYSIS_INSTRUCTIONS, ROW_ANALYSIS_TOOLS } = await import("./row-analysis-agent");
    expect(Object.keys(ROW_ANALYSIS_TOOLS).sort()).toEqual([
      "aggregateRecords",
      "analyzeRow",
      "fetchRelatedRecords",
      "findRecords",
      "proposeRecordWrite",
    ]);
    expect(ROW_ANALYSIS_INSTRUCTIONS).toContain("优先使用当前记录的关联资源");
    expect(ROW_ANALYSIS_INSTRUCTIONS).toContain("[1]");
    expect(ROW_ANALYSIS_INSTRUCTIONS).toContain("无关联资源");
    // 写入路径依赖：未选中目标行时先定位再提案
    expect(ROW_ANALYSIS_INSTRUCTIONS).toContain("findRecords");
    // JJI-011：全表统计必须走聚合工具，禁止用 findRecords 逐行累加
    expect(ROW_ANALYSIS_INSTRUCTIONS).toContain("aggregateRecords");
    expect(ROW_ANALYSIS_INSTRUCTIONS).toContain("结果仅覆盖 scannedRows/totalRows 条");
  });
});

describe("chitchat agent", () => {
  test("createChitchatAgent 工厂存在并无 tool", async () => {
    const mod = await import("./chitchat-agent");
    expect(typeof mod.createChitchatAgent).toBe("function");
    expect(typeof mod.CHITCHAT_AGENT_ID).toBe("string");
    expect(Object.keys(mod.CHITCHAT_TOOLS)).toEqual([]);
  });
});

describe("resource agent", () => {
  test("createResourceAgent 工厂存在并返回 Agent", async () => {
    const mod = await import("./resource-agent");
    expect(typeof mod.createResourceAgent).toBe("function");
    expect(typeof mod.RESOURCE_AGENT_ID).toBe("string");
    const agent = mod.createResourceAgent(fakeSettings);
    expect(typeof agent.generate).toBe("function");
  });

  test("resource agent 只注册只读/草稿工具，不直接保存资源", async () => {
    const { RESOURCE_TOOLS } = await import("./resource-agent");
    expect(Object.keys(RESOURCE_TOOLS).sort()).toEqual([
      "createResourceDraftIntent",
      "getResourceDetail",
      "searchResources",
    ]);
    expect(Object.keys(RESOURCE_TOOLS)).not.toContain("saveResource");
  });
});
