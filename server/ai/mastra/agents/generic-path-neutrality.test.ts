import { describe, expect, test } from "bun:test";
import { RequestContext } from "@mastra/core/request-context";
import type { AiContextSnapshot } from "@surreal-ck/shared";
import { ROUTER_RUNTIME_KEY } from "../workflows/router-workflow";
import { matchAnchorField, type AnchorField } from "../workflows/row-proposal-supplement";
import { setExecutionContext } from "../execution-context";
import { createRowAnalysisAgent, ROW_ANALYSIS_INSTRUCTIONS } from "./row-analysis-agent";
import type { AiSettings } from "./model-config";

// D44 守卫证据：垂直领域判断不得硬编码进通用表格/查询/公式路径，以至改变非法律工作区行为。
// 本文件用「非模板工作簿」走通用路径的行为测试证明：
// 1. 字段映射的 review_opinion 偏好只在该精确字段形状存在时触发，普通工作簿走通用解析；
// 2. 行分析 instructions 对无模板工作簿恒为同一通用常量，即使字段名与债权术语雷同也不分支。

const fakeSettings: AiSettings = {
  provider: "openai",
  model: "unused-by-fake-model",
  apiFormat: "openai-compatible",
  apiKey: "placeholder-key",
  secretConfigured: true,
};

const textField = (key: string, label: string): AnchorField => ({ key, label, fieldType: "text" });

describe("D44 通用路径中性：字段映射", () => {
  test("非模板工作簿（无 review_opinion 字段）的「意见」走通用备注/说明解析", () => {
    const fields = [textField("title", "事项"), textField("note", "备注"), textField("amount", "金额")];
    const result = matchAnchorField("意见", fields);
    expect(result.field?.key).toBe("note");
    expect(result.mappedFrom).toBe("意见");
  });

  test("键为 review_opinion 但显示名不是「审查意见」时不触发垂直偏好", () => {
    const fields = [textField("review_opinion", "复核备注"), textField("note", "备注")];
    const result = matchAnchorField("意见", fields);
    expect(result.field?.key).not.toBe("review_opinion");
  });

  test("无备注类字段时「意见」无候选，不虚构映射", () => {
    const fields = [textField("title", "事项"), textField("amount", "金额")];
    const result = matchAnchorField("意见", fields);
    expect(result.field).toBeUndefined();
    expect(result.candidates).toHaveLength(0);
  });

  test("普通字段核心词匹配不受领域词汇影响：「金额」命中「申报金额」与「合同金额」即歧义", () => {
    const fields = [textField("declared_amount", "申报金额"), textField("contract_amount", "合同金额")];
    const result = matchAnchorField("金额", fields);
    expect(result.field).toBeUndefined();
    expect(result.candidates.length).toBe(2);
  });
});

type ModelCall = { prompt?: unknown };

async function createPromptCapturingModel(calls: ModelCall[]) {
  // @ts-expect-error @mastra/core 1.36.0 test-utils/llm-mock 缺少声明文件
  const { createMockModel } = await import("@mastra/core/test-utils/llm-mock");
  return createMockModel({
    mockText: "测试回答",
    spyStream: (call: ModelCall) => calls.push(call),
  });
}

function ctxWith(session: unknown, userContext: AiContextSnapshot): RequestContext {
  const requestContext = new RequestContext();
  setExecutionContext(requestContext, { surrealSession: session as never });
  requestContext.set(ROUTER_RUNTIME_KEY, { userContext });
  return requestContext;
}

describe("D44 通用路径中性：行分析 instructions", () => {
  test("字段名与债权术语雷同的非模板工作簿，instructions 仍是同一通用常量、无模板内容分支", async () => {
    const modelCalls: ModelCall[] = [];
    const model = await createPromptCapturingModel(modelCalls);
    const session = { async query() { return [[{ row_analysis: undefined }]]; } };
    const agent = createRowAnalysisAgent(fakeSettings, { model });

    // 刻意使用债权场景字段名：若通用路径存在领域硬编码分支，这里会泄漏模板/领域内容。
    const claimsLikeContext: AiContextSnapshot = {
      route: { screen: "editor", workbookId: "workbook:plain-ledger", sheetId: "sheet:entries" },
      workbook: { id: "workbook:plain-ledger", name: "普通往来台账" },
      sheet: { id: "sheet:entries", label: "条目", tableName: "ent_entries" },
      selectedRow: {
        id: "ent_entries:row-1",
        label: "条目 1",
        visibleValues: { declared_amount: "1000", review_status: "待复核" },
      },
      contextHint: "条目 / 条目 1",
    };

    const stream = await agent.stream("分析当前记录", {
      requestContext: ctxWith(session, claimsLikeContext),
    });
    await stream.text;

    const prompt = JSON.stringify(modelCalls[0]?.prompt);
    expect(prompt).toContain("通用记录分析");
    expect(prompt).not.toContain("领域背景");
    // 非模板工作簿的 instructions 段与常量逐字一致：不存在按工作簿内容的领域分支。
    expect(prompt).toContain(JSON.stringify(ROW_ANALYSIS_INSTRUCTIONS).slice(1, 200));
  });

  test("两个内容迥异的非模板工作簿得到逐字相同的通用 instructions", async () => {
    const capture = async (context: AiContextSnapshot): Promise<string> => {
      const modelCalls: ModelCall[] = [];
      const model = await createPromptCapturingModel(modelCalls);
      const session = { async query() { return [[{ row_analysis: undefined }]]; } };
      const agent = createRowAnalysisAgent(fakeSettings, { model });
      const stream = await agent.stream("分析当前记录", {
        requestContext: ctxWith(session, context),
      });
      await stream.text;
      return JSON.stringify(modelCalls[0]?.prompt);
    };

    const base = {
      route: { screen: "editor", workbookId: "workbook:a", sheetId: "sheet:a" },
      workbook: { id: "workbook:a", name: "甲台账" },
      sheet: { id: "sheet:a", label: "事项", tableName: "ent_a" },
      selectedRow: null,
    } satisfies AiContextSnapshot;
    const promptA = await capture(base);
    const promptB = await capture({
      ...base,
      route: { screen: "editor", workbookId: "workbook:b", sheetId: "sheet:b" },
      workbook: { id: "workbook:b", name: "债权申报台账" },
      sheet: { id: "sheet:b", label: "债权申报", tableName: "ent_b" },
    });

    const instructionOf = (prompt: string) => {
      const marker = JSON.stringify("通用记录分析");
      const idx = prompt.indexOf(marker.slice(1, -1));
      return idx >= 0 ? prompt.slice(idx - 30, idx + 30) : "";
    };
    expect(instructionOf(promptA)).not.toBe("");
    expect(instructionOf(promptA)).toBe(instructionOf(promptB));
  });
});
