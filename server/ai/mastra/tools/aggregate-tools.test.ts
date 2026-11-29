import { describe, expect, test } from "bun:test";
import { RequestContext } from "@mastra/core/request-context";
import { setExecutionContext } from "../execution-context";
import {
  aggregateRows,
  aggregateRecordsTool,
  coverageNotice,
} from "./aggregate-tools";
import {
  BANKRUPTCY_CLAIM_COLUMNS,
  BANKRUPTCY_CLAIMS,
  BANKRUPTCY_CREDITORS,
  EXPECTED_REVIEW_STATUS_GROUPS,
  TOTAL_DECLARED_AMOUNT,
} from "./fixtures/bankruptcy-claims";

/**
 * 按 SQL 语义应答的 fake session：区分「读表定义」「计数」「扫描行」「解析引用」。
 * 这样测试能断言工具真实发出的查询形状（有界扫描 + 全表计数），而不只是断言返回值。
 */
function makeClaimsSession(options: {
  rows?: Array<Record<string, unknown>>;
  total?: number;
  columnDefs?: ReadonlyArray<{ key: string; label: string; field_type: string }>;
} = {}) {
  const rows = options.rows ?? BANKRUPTCY_CLAIMS.map((claim) => ({ ...claim }));
  const total = options.total ?? rows.length;
  const calls: { sql: string; vars?: Record<string, unknown> }[] = [];
  const session = {
    calls,
    async query(sql: string, vars?: Record<string, unknown>) {
      calls.push({ sql, vars });
      if (sql.includes("current_user")) return [["user:tester"]];
      if (sql.includes("count()")) return [[{ total }]];
      if (sql.includes("column_defs")) {
        return [[{
          id: "sheet:claims",
          table_name: "ent_claims",
          column_defs: options.columnDefs ?? BANKRUPTCY_CLAIM_COLUMNS,
        }]];
      }
      if (sql.includes("type::table($tb)") && vars?.tb === "ent_claims_creditors") {
        const wanted = new Set((vars.ids as Array<{ toString(): string }>).map((id) => String(id)));
        return [BANKRUPTCY_CREDITORS.filter((creditor) => wanted.has(creditor.id))
          .map((creditor) => ({ id: creditor.id, creditor_name: creditor.creditor_name }))];
      }
      if (sql.includes("type::table($tb)")) {
        const limit = Number(vars?.lim ?? rows.length);
        return [rows.slice(0, limit)];
      }
      return [[]];
    },
  };
  return session;
}

function ctxWithSession(session: unknown): { requestContext: RequestContext } {
  const requestContext = new RequestContext();
  setExecutionContext(requestContext, { surrealSession: session as never, sessionKey: "user:tester" });
  return { requestContext };
}

type AggregateToolResult = {
  sheetId: string;
  tableName: string;
  groupBy: string;
  groupByLabel: string;
  valueFields: Array<{ key: string; label: string }>;
  totalRows: number;
  scannedRows: number;
  truncated: boolean;
  coverage: "full" | "partial";
  coverageNotice: string;
  groups: Array<{ key: string; label: string; records: number; sums: Record<string, number>; missing: Record<string, number> }>;
  totals: Record<string, number>;
  missingTotals: Record<string, number>;
  groupCount: number;
  groupsTruncated: boolean;
};

async function runAggregate(
  input: { sheetId: string; groupBy: string; valueFields?: string[]; scanLimit?: number },
  session: ReturnType<typeof makeClaimsSession>,
): Promise<AggregateToolResult> {
  const execute = aggregateRecordsTool.execute as unknown as (
    input: typeof input,
    ctx: { requestContext: RequestContext },
  ) => Promise<AggregateToolResult>;
  return await execute(input, ctxWithSession(session));
}

describe("aggregateRows — 纯聚合（JJI-011）", () => {
  test("12 条 5 类审查状态：分组记录数与金额合计精确", () => {
    const result = aggregateRows(BANKRUPTCY_CLAIMS as unknown as Array<Record<string, unknown>>, {
      groupKey: "review_status",
      valueKeys: ["declared_amount"],
    });

    expect(result.groups).toHaveLength(5);
    const byKey = new Map(result.groups.map((group) => [group.key, group]));
    for (const expected of EXPECTED_REVIEW_STATUS_GROUPS) {
      const group = byKey.get(expected.key);
      expect(group?.records).toBe(expected.records);
      expect(group?.sums.declared_amount).toBe(expected.declared_amount);
    }
    expect(result.totals.declared_amount).toBe(TOTAL_DECLARED_AMOUNT);
    expect(result.groups.reduce((sum, group) => sum + group.records, 0)).toBe(12);
  });

  test("缺失值不当 0 混入：单列缺失计数与合计分开报", () => {
    const result = aggregateRows(
      [
        { status: "已审定", amount: 100 },
        { status: "已审定", amount: null },
        { status: "待审查", amount: "250" },
      ],
      { groupKey: "status", valueKeys: ["amount"] },
    );
    const audited = result.groups.find((group) => group.key === "已审定");
    expect(audited?.sums.amount).toBe(100);
    expect(audited?.missing.amount).toBe(1);
    expect(result.missingTotals.amount).toBe(1);
    expect(result.totals.amount).toBe(350);
  });
});

describe("coverageNotice — 覆盖度文案（JJI-011）", () => {
  test("扫全时说清是全表；截断时必须写「部分结果（仅覆盖 N/M 条）」", () => {
    expect(coverageNotice(12, 12)).toContain("已覆盖全表 12 条");
    const partial = coverageNotice(1000, 1500);
    expect(partial).toContain("部分结果（仅覆盖 1000/1500 条）");
    expect(partial).toContain("不能作为全表总计");
  });
});

describe("aggregateRecords 工具（JJI-011）", () => {
  test("12 条 5 类审查状态：返回 12 条与 7,481,000 元，且覆盖度为全表", async () => {
    const session = makeClaimsSession();
    const result = await runAggregate(
      { sheetId: "sheet:claims", groupBy: "审查状态" },
      session,
    );

    expect(result.groupBy).toBe("review_status");
    expect(result.groupByLabel).toBe("审查状态");
    expect(result.totalRows).toBe(12);
    expect(result.scannedRows).toBe(12);
    expect(result.truncated).toBe(false);
    expect(result.coverage).toBe("full");
    expect(result.coverageNotice).toContain("已覆盖全表 12 条");
    expect(result.totals.declared_amount).toBe(TOTAL_DECLARED_AMOUNT);
    expect(result.groups).toHaveLength(5);
    const byKey = new Map(result.groups.map((group) => [group.key, group]));
    expect(byKey.get("不予审定")?.records).toBe(1);
    expect(byKey.get("不予审定")?.sums.declared_amount).toBe(360000);
    expect(byKey.get("部分审定")?.records).toBe(1);
    expect(byKey.get("部分审定")?.sums.declared_amount).toBe(620000);
    expect(result.groups.reduce((sum, group) => sum + group.records, 0)).toBe(12);
    expect(result.groupCount).toBe(5);
    expect(result.groupsTruncated).toBe(false);
  });

  test("扫描上限截断时如实报 partial，并给出「仅覆盖 N/M 条」", async () => {
    const session = makeClaimsSession();
    const result = await runAggregate(
      { sheetId: "sheet:claims", groupBy: "review_status", scanLimit: 5 },
      session,
    );

    expect(result.totalRows).toBe(12);
    expect(result.scannedRows).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.coverage).toBe("partial");
    expect(result.coverageNotice).toContain("部分结果（仅覆盖 5/12 条）");
  });

  test("按债权人分组时给出可辨识名称而不是裸记录 id（JJI-010）", async () => {
    const session = makeClaimsSession();
    const result = await runAggregate(
      { sheetId: "sheet:claims", groupBy: "债权人", valueFields: ["申报金额"] },
      session,
    );

    const labels = result.groups.map((group) => group.label);
    expect(labels).toContain("华辰建设有限公司");
    expect(labels).not.toContain("ent_claims_creditors:huachen");
    expect(result.groups.every((group) => !group.key.startsWith("ent_claims_creditors:"))).toBe(false);
    const huachen = result.groups.find((group) => group.label === "华辰建设有限公司");
    expect(huachen?.records).toBe(3);
    expect(huachen?.sums.declared_amount).toBe(3370000);
  });

  test("分组字段不在列定义里时明确报错，不静默给出错误汇总", async () => {
    const session = makeClaimsSession();
    await expect(
      runAggregate({ sheetId: "sheet:claims", groupBy: "不存在的字段" }, session),
    ).rejects.toThrow(/分组字段/);
  });

  test("拒绝列定义中含非法字段名的分组字段", async () => {
    const session = makeClaimsSession({
      columnDefs: [{ key: "review-status", label: "审查状态", field_type: "single_select" }],
    });
    await expect(
      runAggregate({ sheetId: "sheet:claims", groupBy: "审查状态" }, session),
    ).rejects.toThrow("分组字段名不合法: review-status");
    expect(session.calls).toHaveLength(1);
  });

  test("拒绝列定义中含非法字段名的数值字段", async () => {
    const session = makeClaimsSession({
      columnDefs: [
        ...BANKRUPTCY_CLAIM_COLUMNS,
        { key: "declared-amount", label: "补充金额", field_type: "decimal" },
      ],
    });
    await expect(
      runAggregate({ sheetId: "sheet:claims", groupBy: "审查状态", valueFields: ["补充金额"] }, session),
    ).rejects.toThrow("数值字段名不合法: declared-amount");
    expect(session.calls).toHaveLength(1);
  });

  test("分组字段同时求和时只投影一次", async () => {
    const session = makeClaimsSession();
    const result = await runAggregate({
      sheetId: "sheet:claims",
      groupBy: "申报金额",
      valueFields: ["declared_amount", "interest_amount"],
    }, session);
    const scan = session.calls.find((call) => call.sql.includes("LIMIT $lim"));
    expect(scan?.sql).toBe("SELECT declared_amount, interest_amount FROM type::table($tb) LIMIT $lim");
    expect(result.totals.declared_amount).toBe(TOTAL_DECLARED_AMOUNT);
  });

  test("扫描行数受 scanLimit 约束（有界扫描）", async () => {
    const session = makeClaimsSession();
    await runAggregate({ sheetId: "sheet:claims", groupBy: "review_status", scanLimit: 3 }, session);
    const scan = session.calls.find((call) => call.sql.includes("LIMIT $lim"));
    expect(scan?.vars?.lim).toBe(3);
  });
});
