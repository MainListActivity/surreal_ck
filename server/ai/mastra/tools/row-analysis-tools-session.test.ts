import { describe, expect, test } from "bun:test";
import { RequestContext } from "@mastra/core/request-context";
import { RecordId, type Surreal } from "surrealdb";
import { setExecutionContext } from "../execution-context";
import { readSessionMemory } from "../session/ai-session-memory";
import { ROUTER_RUNTIME_KEY } from "../workflows/router-workflow";

function makeFakeSession(results: unknown[]) {
  const calls: { sql: string; vars?: Record<string, unknown> }[] = [];
  let cursor = 0;
  return {
    calls,
    async query(sql: string, vars?: Record<string, unknown>) {
      calls.push({ sql, vars });
      return results[cursor++];
    },
  };
}

function ctxWithSession(session: unknown): { requestContext: RequestContext } {
  const requestContext = new RequestContext();
  setExecutionContext(requestContext, { surrealSession: session as never });
  return { requestContext };
}

describe("row-analysis tools — 走调用者 session", () => {
  test("analyzeRow 传入 values+fields 时纯构造提案（不碰 session/DB）", async () => {
    const { analyzeRowTool } = await import("./row-analysis-tools");
    const execute = analyzeRowTool.execute as unknown as (input: {
      sheetId: string;
      recordId: string;
      values: Record<string, unknown>;
      fields: { key: string; label: string; fieldType: string }[];
      suggestions: { field: string; suggestedValue: unknown; basis: string; confidence: "high" | "medium" | "low" }[];
    }) => Promise<{ intent: { type: string; proposals: { field: string }[] } }>;

    const result = await execute({
      sheetId: "sheet:devices",
      recordId: "ent_devices:abc",
      values: { name: "张三", amount: 100 },
      fields: [
        { key: "name", label: "名称", fieldType: "text" },
        { key: "amount", label: "金额", fieldType: "number" },
      ],
      suggestions: [
        { field: "amount", suggestedValue: 200, basis: "据证据", confidence: "high" },
      ],
    });
    expect(result.intent.type).toBe("row-patch-proposal");
    expect(result.intent.proposals).toHaveLength(1);
    expect(result.intent.proposals[0].field).toBe("amount");
  });

  test("analyzeRow 缺 values/fields 时用 session 读当前行和列定义", async () => {
    // 第一条 query：读 sheet 拿 table_name + column_defs；第二条：读 record
    const session = makeFakeSession([
      [[{ id: "sheet:devices", table_name: "ent_devices", column_defs: [
        { key: "name", label: "名称", fieldType: "text" },
        { key: "amount", label: "金额", fieldType: "number" },
      ] }]],
      [[{ id: "ent_devices:abc", name: "冷却泵", amount: 100 }]],
    ]);
    const { analyzeRowTool } = await import("./row-analysis-tools");
    const execute = analyzeRowTool.execute as unknown as (
      input: {
        workbookId: string;
        sheetId: string;
        recordId: string;
        suggestions: { field: string; suggestedValue: unknown; basis: string; confidence: "high" | "medium" | "low" }[];
      },
      ctx: { requestContext: RequestContext },
    ) => Promise<{ intent: { proposals: { field: string; currentValue: unknown }[] } }>;

    const result = await execute({
      workbookId: "workbook:1",
      sheetId: "sheet:devices",
      recordId: "ent_devices:abc",
      suggestions: [{ field: "amount", suggestedValue: 200, basis: "据证据", confidence: "high" }],
    }, ctxWithSession(session));

    expect(session.calls.length).toBeGreaterThanOrEqual(2);
    expect(result.intent.proposals[0].currentValue).toBe(100);
  });

  test("fetchRelatedRecords 优先读取当前记录关联资源并返回结构化 citations", async () => {
    const session = makeFakeSession([
      [[{
        resource_id: "resource_item:r1",
        title: "巡检规程文档",
        summary: "规程摘要",
        source_url: "https://example.test/case",
        evidence: [{ order: 0, text: "读数超过阈值时应复核。" }],
      }]],
    ]);
    const { fetchRelatedRecordsTool } = await import("./row-analysis-tools");
    const execute = fetchRelatedRecordsTool.execute as unknown as (
      input: {
        recordId: string;
        values: Record<string, unknown>;
        fields: { key: string; label: string; fieldType: string }[];
      },
      ctx: { requestContext: RequestContext },
    ) => Promise<{
      source: string;
      items: unknown[];
      citations: Array<{ index: number; resourceId: string; title: string; sourceUrl?: string }>;
    }>;

    const result = await execute({
      recordId: "ent_devices:c1",
      values: { vendor: new RecordId("ent_vendor", "a") },
      fields: [{ key: "vendor", label: "供应商", fieldType: "reference" }],
    }, ctxWithSession(session));

    expect(session.calls).toHaveLength(1);
    expect(session.calls[0]!.sql).toContain("FROM $record<-resource_record_link");
    expect(result.source).toBe("record-resources");
    expect(result.citations).toEqual([{
      index: 1,
      resourceId: "resource_item:r1",
      title: "巡检规程文档",
      sourceUrl: "https://example.test/case",
      evidence: [{ order: 0, text: "读数超过阈值时应复核。" }],
    }]);
  });

  test("当前记录无关联资源时回退读取普通 reference 字段", async () => {
    const session = makeFakeSession([
      [[{ table_name: "ent_devices", column_defs: [
        { key: "vendor", label: "供应商", field_type: "reference", reference_table: "ent_vendor" },
      ] }]],
      [[{ vendor: new RecordId("ent_vendor", "a") }]],
      [[]],
      [[{ id: { tb: "ent_vendor", id: "a" }, name: "甲公司" }]],
    ]);
    const { fetchRelatedRecordsTool } = await import("./row-analysis-tools");
    const execute = fetchRelatedRecordsTool.execute as unknown as (
      input: {
        sheetId: string;
        recordId: string;
      },
      ctx: { requestContext: RequestContext },
    ) => Promise<{ source: string; items: unknown[]; citations: unknown[] }>;

    const result = await execute({
      sheetId: "sheet:devices",
      recordId: "ent_devices:c1",
    }, ctxWithSession(session));

    expect(session.calls).toHaveLength(4);
    expect(session.calls[3]!.sql).toBe("SELECT * FROM $ids");
    expect(result).toEqual({
      source: "related-records",
      items: [{ id: "ent_vendor:a", name: "甲公司" }],
      citations: [],
    });
  });
});

describe("proposeRecordWrite 提案字段名归一化（session 读 column_defs）", () => {
  test("label 归一到存储 key、未知字段丢弃；无 session 时保持透传", async () => {
    // QA 报障场景：提案 field=「状态」label，存储键是 field_2。
    const session = makeFakeSession([
      [[{ column_defs: [
        { key: "field_1", label: "标题", field_type: "text" },
        { key: "field_2", label: "状态", field_type: "single_select" },
      ] }]],
    ]);
    const { proposeRecordWriteTool } = await import("./row-analysis-tools");
    const execute = proposeRecordWriteTool.execute as unknown as (
      input: {
        operation: "create" | "update";
        sheetId: string;
        recordId?: string;
        proposals: Array<{ field: string; currentValue: unknown; suggestedValue: unknown; basis: string; confidence: "high" | "medium" | "low" }>;
      },
      ctx?: { requestContext: RequestContext },
    ) => Promise<{ intent: { proposals: Array<{ field: string }>; dropped?: Array<{ field: string; reason: string }> } }>;

    const result = await execute({
      operation: "update",
      sheetId: "sheet:members",
      recordId: "ent_members:m1",
      proposals: [
        { field: "状态", currentValue: "在职", suggestedValue: "离职", basis: "成员表更新", confidence: "high" },
        { field: "field_1", currentValue: "甲", suggestedValue: "乙", basis: "key 原样保留", confidence: "medium" },
        { field: "幽灵字段", currentValue: null, suggestedValue: "x", basis: "未知字段被丢弃", confidence: "low" },
      ],
    }, ctxWithSession(session));

    expect(result.intent.proposals.map((p) => p.field)).toEqual(["field_2", "field_1"]);
    expect(result.intent.dropped).toEqual([{ field: "幽灵字段", reason: "unknown-field" }]);

    // 无 session：行为不变，原样透传。
    const passthrough = await execute({
      operation: "create",
      sheetId: "sheet:members",
      proposals: [{ field: "状态", currentValue: null, suggestedValue: "在职", basis: "b", confidence: "high" }],
    });
    expect(passthrough.intent.proposals.map((p) => p.field)).toEqual(["状态"]);
    expect(passthrough.intent.dropped).toBeUndefined();
  });

  test("追加模式与保留原意依据不会静默覆盖原有文本（JJI-NEW-003）", async () => {
    const { analyzeRowTool, proposeRecordWriteTool } = await import("./row-analysis-tools");
    const analyze = analyzeRowTool.execute as unknown as (input: {
      sheetId: string;
      recordId: string;
      values: Record<string, unknown>;
      fields: { key: string; label: string; fieldType: string }[];
      suggestions: Array<{
        field: string;
        suggestedValue: unknown;
        basis: string;
        confidence: "high" | "medium" | "low";
        mode?: "replace" | "append";
        separator?: string;
      }>;
    }) => Promise<{ intent: { proposals: Array<{ field: string; currentValue: unknown; suggestedValue: unknown }> } }>;

    const explicitAppend = await analyze({
      sheetId: "sheet:claims",
      recordId: "ent_claims:c1",
      values: { review_opinion: "已核对合同原件。" },
      fields: [{ key: "review_opinion", label: "审查意见", fieldType: "text" }],
      suggestions: [
        { field: "review_opinion", suggestedValue: "待补充银行流水。", basis: "增加说明", confidence: "high", mode: "append" },
      ],
    });
    expect(explicitAppend.intent.proposals[0]).toMatchObject({
      field: "review_opinion",
      currentValue: "已核对合同原件。",
      suggestedValue: "已核对合同原件。\n待补充银行流水。",
    });

    const implicitAppend = await analyze({
      sheetId: "sheet:claims",
      recordId: "ent_claims:c1",
      values: { review_opinion: "原意见：合同有效。" },
      fields: [{ key: "review_opinion", label: "审查意见", fieldType: "text" }],
      suggestions: [
        { field: "review_opinion", suggestedValue: "仅新增这一句。", basis: "保留原意见，在末尾追加说明。", confidence: "medium" },
      ],
    });
    expect(implicitAppend.intent.proposals[0]!.suggestedValue).toBe("原意见：合同有效。\n仅新增这一句。");

    const alreadyMerged = await analyze({
      sheetId: "sheet:claims",
      recordId: "ent_claims:c1",
      values: { review_opinion: "原意见：合同有效。" },
      fields: [{ key: "review_opinion", label: "审查意见", fieldType: "text" }],
      suggestions: [
        { field: "review_opinion", suggestedValue: "原意见：合同有效。\n仅新增这一句。", basis: "保留原意见并追加说明。", confidence: "high", mode: "append" },
      ],
    });
    expect(alreadyMerged.intent.proposals[0]!.suggestedValue).toBe("原意见：合同有效。\n仅新增这一句。");

    const explicitReplace = await analyze({
      sheetId: "sheet:claims",
      recordId: "ent_claims:c1",
      values: { review_opinion: "旧错误意见" },
      fields: [{ key: "review_opinion", label: "审查意见", fieldType: "text" }],
      suggestions: [
        { field: "review_opinion", suggestedValue: "更正后的完整结论", basis: "根据最新终审结论改写", confidence: "high" },
      ],
    });
    expect(explicitReplace.intent.proposals[0]!.suggestedValue).toBe("更正后的完整结论");

    // proposeRecordWrite 在 update 时优先以 DB 权威 currentValue 合成完整值
    const session = makeFakeSession([
      [[{ column_defs: [{ key: "review_opinion", label: "审查意见", field_type: "text" }] }]],
      [[{ id: "ent_claims:c1", review_opinion: "数据库里的原始审查意见。" }]],
    ]);
    const propose = proposeRecordWriteTool.execute as unknown as (
      input: {
        operation: "update";
        sheetId: string;
        recordId: string;
        proposals: Array<{ field: string; currentValue: unknown; suggestedValue: unknown; basis: string; confidence: "high" }>;
      },
      ctx?: { requestContext: RequestContext },
    ) => Promise<{ intent: { proposals: Array<{ field: string; currentValue: unknown; suggestedValue: unknown }> } }>;

    const writeRes = await propose({
      operation: "update",
      sheetId: "sheet:claims",
      recordId: "ent_claims:c1",
      proposals: [
        { field: "审查意见", currentValue: "模型误填的空值", suggestedValue: "追加说明：复核无误。", basis: "保留原审查意见并补充说明", confidence: "high" },
      ],
    }, ctxWithSession(session));
    expect(writeRes.intent.proposals[0]).toMatchObject({
      field: "review_opinion",
      currentValue: "数据库里的原始审查意见。",
      suggestedValue: "数据库里的原始审查意见。\n追加说明：复核无误。",
    });
  });
});

describe("findRecords 按字段值定位记录（def-write-intent-misroute）", () => {
  test("唯一命中返回记录 id 与字段值；查询按归一后的存储 key 过滤", async () => {
    const session = makeFakeSession([
      [[{ id: "sheet:items", table_name: "ent_items", column_defs: [
        { key: "field_1", label: "事项", field_type: "text" },
        { key: "field_2", label: "状态", field_type: "single_select" },
      ] }]],
      [[{ id: "ent_items:a1", field_1: "FV06-ee1-admin-1015-1950-2", field_2: "进行中" }]],
    ]);
    const { findRecordsTool } = await import("./row-analysis-tools");
    const execute = findRecordsTool.execute as unknown as (
      input: { sheetId: string; field: string; value: string; limit?: number },
      ctx?: { requestContext: RequestContext },
    ) => Promise<{ matches: { id: string; values: Record<string, unknown> }[] }>;

    const result = await execute(
      { sheetId: "sheet:items", field: "事项", value: "FV06-ee1-admin-1015-1950-2" },
      ctxWithSession(session),
    );

    expect(session.calls).toHaveLength(2);
    // label「事项」归一到存储 key field_1 后才进查询
    expect(session.calls[1]!.sql).toContain("field_1");
    expect(session.calls[1]!.vars).toMatchObject({ table: "ent_items" });
    expect(result.matches).toEqual([
      { id: "ent_items:a1", values: { field_1: "FV06-ee1-admin-1015-1950-2", field_2: "进行中" } },
    ]);
    // 返回纯数据、无 intent——不触发 executor 的 await-write-confirm 挂起
    expect((result as { intent?: unknown }).intent).toBeUndefined();
  });

  test("批量解析债权人，剥离系统字段并按原序记住同工作簿的可编辑锚点", async () => {
    const columnDefs = [
      { key: "creditor", label: "债权人", field_type: "reference", reference_table: "ent_creditors", reference_display_key: "creditor_name" },
      { key: "declared_amount", label: "申报金额", field_type: "decimal" },
      { key: "review_status", label: "审查状态", field_type: "single_select" },
      { key: "reviewed_amount", label: "审定金额", field_type: "decimal" },
      { key: "created_at", label: "创建时间", field_type: "date" },
      { key: "computed", label: "未知列", field_type: "unknown" },
    ];
    const session = makeFakeSession([
      [[{ table_name: "ent_claims", column_defs: columnDefs }]],
      [[
        {
          id: new RecordId("ent_claims", "c01"), workspace: new RecordId("workspace", "test"),
          created_by: new RecordId("user", "test"), created_at: "创建时间", updated_at: "更新时间",
          creditor: new RecordId("ent_creditors", "huachen"), declared_amount: 2800000, review_status: "待审查",
        },
        {
          id: { tb: "ent_claims", id: "c02" }, creditor: { tb: "ent_creditors", id: "yuanhang" },
          declared_amount: 180000, review_status: "审查中",
        },
      ]],
      [[
        { id: new RecordId("ent_creditors", "huachen"), creditor_name: "华辰建设有限公司" },
        { id: { tb: "ent_creditors", id: "yuanhang" }, creditor_name: "远航供应链有限公司" },
      ]],
    ]);
    const requestContext = new RequestContext();
    const sessionKey = "检索结果正序";
    const resolvedLabels = new Map<string, string>();
    setExecutionContext(requestContext, { surrealSession: session as unknown as Surreal, sessionKey, resolvedLabels });
    requestContext.set(ROUTER_RUNTIME_KEY, { userContext: { workbook: { id: "workbook:claims" } } });
    const { findRecordsTool } = await import("./row-analysis-tools");
    const result = await findRecordsTool.execute!({ sheetId: "sheet:claims", field: "审定金额", match: "is_missing" }, { requestContext });

    expect(result).toEqual({
      matches: [
        { id: "ent_claims:c01", values: { creditor: "华辰建设有限公司", declared_amount: 2800000, review_status: "待审查" } },
        { id: "ent_claims:c02", values: { creditor: "远航供应链有限公司", declared_amount: 180000, review_status: "审查中" } },
      ],
      truncated: false,
      returned: 2,
    });
    expect(session.calls).toHaveLength(3);
    const anchors = readSessionMemory(sessionKey)?.anchors;
    expect(anchors?.map(({ recordId }) => recordId)).toEqual(["ent_claims:c01", "ent_claims:c02"]);
    expect(anchors?.[0]).toMatchObject({ workbookId: "workbook:claims", label: "华辰建设有限公司 || 2800000 || 待审查" });
    expect(anchors?.[0]?.fields?.map(({ key }) => key)).toEqual(["declared_amount", "review_status", "reviewed_amount"]);
    expect(resolvedLabels.get("ent_creditors:yuanhang")).toBe("远航供应链有限公司");
  });

  test("字段 key/label 都查不到列时返回空匹配，不发起第二条查询", async () => {
    const session = makeFakeSession([
      [[{ id: "sheet:items", table_name: "ent_items", column_defs: [
        { key: "field_1", label: "事项", field_type: "text" },
      ] }]],
    ]);
    const { findRecordsTool } = await import("./row-analysis-tools");
    const execute = findRecordsTool.execute as unknown as (
      input: { sheetId: string; field: string; value: string },
      ctx?: { requestContext: RequestContext },
    ) => Promise<{ matches: unknown[] }>;

    const result = await execute(
      { sheetId: "sheet:items", field: "幽灵字段", value: "x" },
      ctxWithSession(session),
    );
    expect(result.matches).toEqual([]);
    expect(session.calls).toHaveLength(1);
  });
});
