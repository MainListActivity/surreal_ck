import { describe, expect, test } from "bun:test";
import type { Agent } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import type { Surreal } from "surrealdb";
import type { AiContextSnapshot, AiToolCallRecord } from "@surreal-ck/shared";
import { rememberResolvedLabels } from "../execution-context";
import { makeAgentExecutor } from "./agent-executor";
import { rememberAnchor, rememberAnchors, rememberAnswer } from "../session/ai-session-memory";
import { planAnchorEditProposal } from "./row-proposal-supplement";
import {
  BANKRUPTCY_CLAIM_COLUMNS,
  BANKRUPTCY_CLAIMS,
  BANKRUPTCY_CREDITORS,
} from "../tools/fixtures/bankruptcy-claims";

/**
 * JJI-012 回归：同一会话里「上一轮指出的那一条」要能续上，
 * 并在确实无法唯一定位时一次性说清缺哪一项，而不是重复上一轮答复。
 */

const SESSION_KEY_PREFIX = "user:jji-012-";

const claimsContext: AiContextSnapshot = {
  route: { screen: "editor", workbookId: "workbook:claims", sheetId: "sheet:claims" },
  workbook: { id: "workbook:claims", name: "破产债权管理台账" },
  sheet: { id: "sheet:claims", label: "债权申报", tableName: "ent_claims" },
  selectedRow: {
    id: "ent_claims:c08",
    label: "盛达企业咨询中心 || 360000",
    visibleValues: {
      creditor: "ent_claims_creditors:shengda",
      declared_amount: 360000,
      review_status: "不予审定",
    },
  },
  contextHint: "债权申报 / 盛达企业咨询中心 || 360000",
};

/** 按 SQL 语义应答的 fake session：覆盖锚点解析、上下文引用解析与聚合扫描。 */
function makeSession(options: { scanLimit?: number; sessionKey?: string } = {}) {
  const scanLimit = options.scanLimit ?? BANKRUPTCY_CLAIMS.length;
  const sessionKey = options.sessionKey ?? "user:jji-012";
  const calls: string[] = [];
  const session = {
    calls,
    async query(sql: string, vars?: Record<string, unknown>) {
      calls.push(sql);
      if (sql.includes("current_user")) return [[sessionKey]];
      if (sql.includes("column_defs FROM $sheet")) {
        return [[{ id: "sheet:claims", table_name: "ent_claims", column_defs: BANKRUPTCY_CLAIM_COLUMNS }]];
      }
      if (sql.includes("table_name, column_defs")) {
        return [[{ id: "sheet:claims", table_name: "ent_claims", column_defs: BANKRUPTCY_CLAIM_COLUMNS }]];
      }
      if (sql.includes("count()")) return [[{ total: BANKRUPTCY_CLAIMS.length }]];
      if (sql.includes("type::table($tb)") && vars?.tb === "ent_claims_creditors") {
        const wanted = new Set(((vars.ids as Array<{ toString(): string }>) ?? []).map((id) => String(id)));
        return [BANKRUPTCY_CREDITORS
          .filter((creditor) => wanted.has(creditor.id))
          .map((creditor) => ({ id: creditor.id, creditor_name: creditor.creditor_name }))];
      }
      if (sql.includes("type::table($tb)")) {
        const limit = Number(vars?.lim ?? BANKRUPTCY_CLAIMS.length);
        return [BANKRUPTCY_CLAIMS.slice(0, Math.min(limit, scanLimit)).map((claim) => ({ ...claim }))];
      }
      if (sql.includes("type::table($table)")) {
        const limit = Number(vars?.lim ?? BANKRUPTCY_CLAIMS.length);
        return [BANKRUPTCY_CLAIMS.slice(0, Math.min(limit, scanLimit)).map((claim) => ({ ...claim }))];
      }
      if (sql.includes("FROM $record")) {
        return [[BANKRUPTCY_CLAIMS.find((claim) => claim.id === String(vars?.record)) ?? BANKRUPTCY_CLAIMS[0]]];
      }
      return [[]];
    },
  };
  return session;
}

/** 记录提示词的 fake agent：只吐文本，不调工具（模拟「模型不产提案」）。 */
function fakeTextAgent(text: string, captured: string[] = [], toolCall?: AiToolCallRecord) {
  return {
    async stream(messages: unknown[], options: { onStepFinish: (step: { toolResults: Array<{ payload: AiToolCallRecord }> }) => void }) {
      captured.push(JSON.stringify(messages));
      if (toolCall) options.onStepFinish({ toolResults: [{ payload: toolCall }] });
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", payload: { text } };
          yield { type: "finish", payload: { finishReason: "stop" } };
        })(),
        text: Promise.resolve(text),
        error: undefined,
      };
    },
  } as unknown as Agent;
}

function seedAnchor(sessionKey: string, recordId: string, label: string): void {
  rememberAnchor(sessionKey, {
    workbookId: "workbook:claims",
    sheetId: "sheet:claims",
    recordId,
    label,
    values: { declared_amount: 360000, review_status: "不予审定" },
    fields: [
      { key: "declared_amount", label: "申报金额" },
      { key: "interest_amount", label: "利息" },
      { key: "claim_nature", label: "债权性质" },
      { key: "review_status", label: "审查状态" },
    ],
  });
}

describe("会话锚点续用（JJI-012）", () => {
  test("同一会话指代上一轮唯一记录 → 生成单字段写回提案（确认卡）", async () => {
    seedAnchor(`${SESSION_KEY_PREFIX}unique`, "ent_claims:c08", "盛达企业咨询中心 || 360000");
    const session = makeSession({ sessionKey: `${SESSION_KEY_PREFIX}unique` });
    const captured: string[] = [];

    const out = await makeAgentExecutor(
      fakeTextAgent("我没有找到上一轮指出的那条记录。", captured),
      { ensureExplicitEditProposal: true },
    )({
      taskText: "把上一轮指出的那一条的申报金额改为 360000",
      shared: { userContext: claimsContext, confirmed: {} },
      surrealSession: session as unknown as Surreal,
    });

    expect(out.suspend?.kind).toBe("await-write-confirm");
    const intent = out.suspend && "intent" in out.suspend ? out.suspend.intent : undefined;
    expect(intent?.type).toBe("row-patch-proposal");
    expect(intent && "recordId" in intent ? intent.recordId : null).toBe("ent_claims:c08");
    const proposals = intent && "proposals" in intent ? intent.proposals : [];
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.field).toBe("declared_amount");
    expect(proposals[0]?.suggestedValue).toBe("360000");
    expect(proposals[0]?.currentValue).toBe(360000);
    // 文本里不再否认锚点，而是说明已生成待确认的写回提案。
    expect(out.replyParts).toContainEqual({ code: "anchorProposal", field: "申报金额" });
    // 提示词里带上了锚点，模型才可能续上「上一轮那一条」。
    expect(captured[0]).toContain("ent_claims:c08");
  });

  test("锚点不唯一时一次性说明缺哪一项，不重复上一轮答复全文", async () => {
    seedAnchor(`${SESSION_KEY_PREFIX}ambiguous`, "ent_claims:c08", "盛达企业咨询中心 || 360000");
    rememberAnchor(`${SESSION_KEY_PREFIX}ambiguous`, {
      workbookId: "workbook:claims",
      sheetId: "sheet:claims",
      recordId: "ent_claims:c12",
      label: "远航供应链有限公司 || 76000",
      fields: [{ key: "declared_amount", label: "申报金额" }],
    });
    rememberAnswer(`${SESSION_KEY_PREFIX}ambiguous`, "上一轮已按全部审查状态汇总：共 12 条，合计 7,481,000 元。");
    const session = makeSession({ sessionKey: `${SESSION_KEY_PREFIX}ambiguous` });

    const out = await makeAgentExecutor(
      fakeTextAgent("上一轮已按全部审查状态汇总：共 12 条，合计 7,481,000 元。"),
      { ensureExplicitEditProposal: true },
    )({
      taskText: "把上一轮指出的那一条的申报金额改为 360000",
      shared: { userContext: claimsContext, confirmed: {} },
      surrealSession: session as unknown as Surreal,
    });

    expect(out.suspend).toBeUndefined();
    expect(out.replyParts).toContainEqual({ code: "anchorAmbiguous" });
    expect(out.text).not.toContain("7,481,000");
  });

  test("字段没指清时列出可选字段（一次性说明缺什么）", async () => {
    seedAnchor(`${SESSION_KEY_PREFIX}nofield`, "ent_claims:c08", "盛达企业咨询中心 || 360000");
    const session = makeSession({ sessionKey: `${SESSION_KEY_PREFIX}nofield` });

    const out = await makeAgentExecutor(
      fakeTextAgent("好的，我来处理。"),
      { ensureExplicitEditProposal: true },
    )({
      taskText: "把上一轮指出的那一条改为 360000",
      shared: { userContext: claimsContext, confirmed: {} },
      surrealSession: session as unknown as Surreal,
    });

    expect(out.suspend).toBeUndefined();
    expect(out.replyParts).toContainEqual({ code: "chooseField", fields: expect.arrayContaining(["申报金额"]) });
  });

  test("AI 上下文里的债权人引用显示为名称而不是裸记录 id（JJI-010）", async () => {
    seedAnchor(`${SESSION_KEY_PREFIX}context`, "ent_claims:c08", "盛达企业咨询中心 || 360000");
    const session = makeSession({ sessionKey: `${SESSION_KEY_PREFIX}context` });
    const captured: string[] = [];

    await makeAgentExecutor(fakeTextAgent("已记录。", captured), { ensureExplicitEditProposal: true })({
      taskText: "汇总全部审查状态",
      shared: { userContext: claimsContext, confirmed: {} },
      surrealSession: session as unknown as Surreal,
    });

    expect(captured[0]).toContain("盛达企业咨询中心");
    expect(captured[0]).not.toContain("ent_claims_creditors:shengda");
  });
});

describe("检索列表里的追问定位", () => {
  test("提示词含上一轮答复与唯一记录，已有提案挂起时清除字段缺项说明", async () => {
    const sessionKey = `${SESSION_KEY_PREFIX}ordinal`;
    const first = { sheetId: "sheet:claims", workbookId: "workbook:claims", recordId: "ent_claims:c01",
      label: "华辰建设有限公司 || 2800000 || 待审查", fields: [] };
    rememberAnchors(sessionKey, [first, { ...first, recordId: "ent_claims:c12", label: "远航供应链有限公司 || 76000" }]);
    const lastAnswer = "第一条为华辰建设有限公司，其申报金额为 2,800,000 元。";
    rememberAnswer(sessionKey, `${lastAnswer}${"甲".repeat(1500)}不应进入提示词`);

    const taskText = "为刚才指出的第一条缺失审定金额的记录生成写入备注的提案，拟写入内容为：待核实合同与签收单后审定";
    expect(planAnchorEditProposal(taskText, { anchor: first })).toMatchObject({ kind: "blocked", reason: { code: "chooseField", fields: [] } });
    const intent = {
      type: "row-patch-proposal", sheetId: first.sheetId, recordId: first.recordId,
      proposals: [{ field: "review_opinion", currentValue: null, suggestedValue: "待核实合同与签收单后审定", basis: "备注对应审查意见", confidence: "high" }],
    };
    const captured: string[] = [];
    const text = "已生成审查意见提案，请确认写入。";
    const out = await makeAgentExecutor(
      fakeTextAgent(text, captured, { toolName: "analyzeRow", args: {}, result: { intent } }),
      { ensureExplicitEditProposal: true },
    )({ taskText, shared: { userContext: claimsContext, confirmed: {} }, surrealSession: makeSession({ sessionKey }) as unknown as Surreal });

    expect(captured[0]).toContain("上一轮助手回复（仅供定位上一轮条目与上下文衔接，禁止原样复述）");
    expect(captured[0]).toContain(lastAnswer);
    expect(captured[0]).toContain(`当前追问已唯一定位目标记录：${first.label}`);
    expect(captured[0]).toContain(`recordId=${first.recordId}`);
    expect(captured[0]).not.toContain("ent_claims:c12");
    expect(captured[0]).not.toContain("不应进入提示词");
    expect(out.suspend).toEqual({ kind: "await-write-confirm", intent });
    expect(out.text).toBe(text);
  });

  test("答复与流式增量都使用本轮解析及选中行的标签", async () => {
    const agent = {
      async stream(_messages: unknown, { requestContext }: { requestContext: RequestContext }) {
        rememberResolvedLabels({ requestContext }, new Map([["ent_claims_creditors:huachen", "华辰建设有限公司"]]));
        return {
          fullStream: (async function* () {
            yield { type: "text-delta", payload: { text: "ent_claims_credi" } };
            yield { type: "text-delta", payload: { text: "tors:huachen 与 ent_claims_creditors:shengda。" } };
          })(),
        };
      },
    } as unknown as Agent;
    const streamed: string[] = [];
    const out = await makeAgentExecutor(agent, { ensureExplicitEditProposal: true })({
      taskText: "列出债权人", shared: { userContext: claimsContext, confirmed: {} },
      surrealSession: makeSession() as unknown as Surreal, onDelta: (delta) => streamed.push(delta),
    });
    expect(out.text).toBe("华辰建设有限公司 与 盛达企业咨询中心。");
    expect(streamed.join("")).toBe(out.text);
    expect(out.deltas?.join("")).toBe(out.text);
  });
});

describe("聚合覆盖度披露（JJI-011）", () => {
  test("扫描被上限截断时，答复必须带「部分结果（仅覆盖 N/M 条）」", async () => {
    // @ts-expect-error @mastra/core 1.36.0 test-utils/llm-mock 缺少声明文件
    const { MastraLanguageModelV2Mock } = await import("@mastra/core/test-utils/llm-mock");
    const { Agent } = await import("@mastra/core/agent");
    const { aggregateRecordsTool } = await import("../tools/aggregate-tools");

    const modelStream = (chunks: unknown[]) => ({
      stream: new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    });
    let callCount = 0;
    const model = new MastraLanguageModelV2Mock({
      doStream: async () => {
        callCount += 1;
        if (callCount === 1) {
          return modelStream([
            { type: "stream-start", warnings: [] },
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "aggregateRecords",
              input: JSON.stringify({ sheetId: "sheet:claims", groupBy: "审查状态", scanLimit: 5 }),
            },
            { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]);
        }
        return modelStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "共 5 条，合计 3,541,000 元。" },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } },
        ]);
      },
    });

    const agent = new Agent({
      name: "aggregate-coverage-probe",
      instructions: "汇总审查状态。",
      model,
      tools: { aggregateRecords: aggregateRecordsTool },
    });

    const out = await makeAgentExecutor(agent)({
      taskText: "按全部审查状态给出数量和申报总额",
      shared: { userContext: claimsContext, confirmed: {} },
      surrealSession: makeSession({ scanLimit: 5 }) as unknown as Surreal,
    });

    expect(out.replyParts).toContainEqual({ code: "partialCoverage", scanned: 5, total: 12 });
    expect(out.text).toBe("共 5 条，合计 3,541,000 元。");
  });
});

describe("行检索撞到返回上限（JJI-011）", () => {
  test("findRecords 返回满额时提示改用全表聚合，不让采样结果当全量", async () => {
    // @ts-expect-error @mastra/core 1.36.0 test-utils/llm-mock 缺少声明文件
    const { MastraLanguageModelV2Mock } = await import("@mastra/core/test-utils/llm-mock");
    const { Agent } = await import("@mastra/core/agent");
    const { findRecordsTool } = await import("../tools/row-analysis-tools");

    const modelStream = (chunks: unknown[]) => ({
      stream: new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    });
    let callCount = 0;
    const model = new MastraLanguageModelV2Mock({
      doStream: async () => {
        callCount += 1;
        if (callCount === 1) {
          return modelStream([
            { type: "stream-start", warnings: [] },
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "findRecords",
              input: JSON.stringify({ sheetId: "sheet:claims", field: "review_status", value: "待审查" }),
            },
            { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]);
        }
        return modelStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "共 10 条待审查申报。" },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } },
        ]);
      },
    });

    const agent = new Agent({
      name: "locate-limit-probe",
      instructions: "按状态检索申报记录。",
      model,
      tools: { findRecords: findRecordsTool },
    });

    const out = await makeAgentExecutor(agent)({
      taskText: "列出待审查的申报记录",
      shared: { userContext: claimsContext, confirmed: {} },
      surrealSession: makeSession() as unknown as Surreal,
    });

    expect(out.replyParts).toContainEqual({ code: "locateLimited", count: 10 });
  });
});
