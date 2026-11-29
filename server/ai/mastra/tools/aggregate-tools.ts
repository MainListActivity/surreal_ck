import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { StringRecordId } from "surrealdb";
import type { GridColumnDef } from "@surreal-ck/shared";
import { getSurrealSession, type ToolRequestContext } from "../execution-context";
import { runBoundedTool } from "./bounded-tool";
import {
  collectReferenceSpecs,
  resolveReferenceLabels,
  type ReferenceSpec,
} from "./reference-display";

/**
 * 有界全表结构化聚合工具（JJI-011）。
 *
 * 生产事故形态：「问问吉吉」按全部审查状态汇总时只返回 10 条（findRecords 的默认上限），
 * AI 把 10 条的合计直接标成「总计」——漏掉了「不予审定」「部分审定」两条。
 *
 * 本工具的契约：
 * - **有界扫描**：一次扫描全表（默认上限 1000 行，最大 5000 行），不按行返回；
 * - **如实报覆盖度**：返回全表行数 totalRows、实际扫描行数 scannedRows、是否截断 truncated；
 * - **精确聚合**：按分组字段统计记录数，并对数值字段做 SUM（缺失值单独计数，不当 0 混入）；
 * - **截断必须披露**：truncated 为真时给出「部分结果（仅覆盖 N/M 条）」文案，
 *   调用方（executor）会把它强制补进用户可见答案，杜绝把采样结果标成全表总计。
 */

/** 默认扫描上限：一次最多聚合这么多行，超出即截断并披露。 */
export const DEFAULT_AGGREGATE_SCAN_LIMIT = 1000;
/** 扫描上限最大值（防止模型把一次聚合拉成全表导出）。 */
export const MAX_AGGREGATE_SCAN_LIMIT = 5000;
/** 返回分组数上限（按记录数降序取前 N 组，避免高基数字段把模型上下文撑爆）。 */
export const MAX_AGGREGATE_GROUPS = 200;

/** 数值字段类型：只有这些字段参与 SUM。 */
const NUMERIC_FIELD_TYPES = new Set(["number", "decimal"]);

function firstStatementRows<T>(queryResult: unknown): T[] {
  if (!Array.isArray(queryResult)) return [];
  const first = queryResult[0];
  return Array.isArray(first) ? (first as T[]) : [];
}

function isSafeIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

type ColumnLike = {
  key: string;
  label: string;
  fieldType: string;
  referenceTable?: string;
  referenceDisplayKey?: string;
};

/** sheet.column_defs（stored 蛇形键）→ 工具内部用的列形状。 */
function readColumnDefs(columnDefs: unknown): ColumnLike[] {
  if (!Array.isArray(columnDefs)) return [];
  return columnDefs.flatMap((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const def = raw as {
      key?: unknown;
      label?: unknown;
      field_type?: unknown;
      reference_table?: unknown;
      reference_display_key?: unknown;
    };
    if (typeof def.key !== "string" || !def.key) return [];
    return [{
      key: def.key,
      label: typeof def.label === "string" ? def.label : def.key,
      fieldType: typeof def.field_type === "string" ? def.field_type : "unknown",
      ...(typeof def.reference_table === "string" ? { referenceTable: def.reference_table } : {}),
      ...(typeof def.reference_display_key === "string" ? { referenceDisplayKey: def.reference_display_key } : {}),
    }];
  });
}

/** 列 key 或 label → 列；命中多个（同 label）时返回 undefined（不猜）。 */
function resolveColumn(columns: readonly ColumnLike[], name: string): ColumnLike | undefined {
  const byKey = columns.find((column) => column.key === name);
  if (byKey) return byKey;
  const byLabel = columns.filter((column) => column.label === name);
  return byLabel.length === 1 ? byLabel[0] : undefined;
}

export type AggregateGroup = {
  /** 分组值的原始形态（引用列是记录 id，由调用方决定是否再解析）。 */
  key: string;
  /** 该组的记录数。 */
  records: number;
  /** 各数值字段的 SUM（键为字段 key）。 */
  sums: Record<string, number>;
  /** 各数值字段缺失/非数值的条数（不计入 SUM）。 */
  missing: Record<string, number>;
};

export type AggregateResult = {
  groups: AggregateGroup[];
  /** 扫描范围内的合计（各数值字段）。 */
  totals: Record<string, number>;
  /** 各数值字段缺失/非数值的总条数。 */
  missingTotals: Record<string, number>;
};

/** 数值化：只接受有限数字；decimal 以字符串回传时同样接受。 */
function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** 求和后按分取整，避免浮点噪声（如 0.1+0.2）。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 纯聚合：按 groupKey 分组，统计记录数与数值字段 SUM。
 * 分组值统一转成字符串（缺失值归入「（空）」桶）。
 */
export function aggregateRows(
  rows: readonly Record<string, unknown>[],
  options: { groupKey: string; valueKeys: readonly string[] },
): AggregateResult {
  const groups = new Map<string, AggregateGroup>();
  const totals: Record<string, number> = {};
  const missingTotals: Record<string, number> = {};
  for (const key of options.valueKeys) {
    totals[key] = 0;
    missingTotals[key] = 0;
  }

  for (const row of rows) {
    const rawGroup = row[options.groupKey];
    const groupKey = rawGroup == null || rawGroup === "" ? "（空）" : String(rawGroup);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        key: groupKey,
        records: 0,
        sums: Object.fromEntries(options.valueKeys.map((key) => [key, 0])),
        missing: Object.fromEntries(options.valueKeys.map((key) => [key, 0])),
      };
      groups.set(groupKey, group);
    }
    group.records += 1;
    for (const valueKey of options.valueKeys) {
      const numeric = toNumber(row[valueKey]);
      if (numeric === undefined) {
        group.missing[valueKey] = (group.missing[valueKey] ?? 0) + 1;
        missingTotals[valueKey] = (missingTotals[valueKey] ?? 0) + 1;
        continue;
      }
      group.sums[valueKey] = (group.sums[valueKey] ?? 0) + numeric;
      totals[valueKey] = (totals[valueKey] ?? 0) + numeric;
    }
  }

  return {
    groups: [...groups.values()].map((group) => ({
      ...group,
      sums: Object.fromEntries(Object.entries(group.sums).map(([key, value]) => [key, round2(value)])),
    })),
    totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, round2(value)])),
    missingTotals,
  };
}

/** 覆盖度文案：截断时必须说「部分结果（仅覆盖 N/M 条）」，未截断时说清是全表。 */
export function coverageNotice(scannedRows: number, totalRows: number): string {
  if (totalRows > scannedRows) {
    return `部分结果（仅覆盖 ${scannedRows}/${totalRows} 条）：本次只统计了已扫描范围内的记录，不能作为全表总计。`;
  }
  return `已覆盖全表 ${totalRows} 条记录（${scannedRows}/${totalRows}），以下合计为全表总计。`;
}

const AggregateGroupSchema = z.object({
  key: z.string(),
  label: z.string(),
  records: z.number().int().nonnegative(),
  sums: z.record(z.string(), z.number()),
  missing: z.record(z.string(), z.number()),
});

const AggregateOutputSchema = z.object({
  sheetId: z.string(),
  tableName: z.string(),
  groupBy: z.string(),
  groupByLabel: z.string(),
  valueFields: z.array(z.object({ key: z.string(), label: z.string() })),
  totalRows: z.number().int().nonnegative(),
  scannedRows: z.number().int().nonnegative(),
  truncated: z.boolean(),
  coverage: z.enum(["full", "partial"]),
  coverageNotice: z.string(),
  groups: z.array(AggregateGroupSchema),
  /** 分组总数（可能大于 groups.length）。 */
  groupCount: z.number().int().nonnegative(),
  /** 分组是否因上限被截断（只返回记录数最多的前 N 组）。 */
  groupsTruncated: z.boolean(),
  totals: z.record(z.string(), z.number()),
  missingTotals: z.record(z.string(), z.number()),
});

export const aggregateRecordsTool = createTool({
  id: "aggregateRecords",
  description: [
    "对目标数据表做有界全表结构化聚合：按一个分组字段统计各组的记录数，并对数值字段求和。",
    "回答「共几条、合计多少钱、按状态/性质各多少」这类问题时必须用本工具，",
    "不要用 findRecords 逐行累加（findRecords 默认只返回 10 条，会漏数据）。",
    "返回 totalRows（全表可见行数）、scannedRows（实际扫描行数）、truncated（是否因扫描上限被截断）；",
    "truncated 为真时只能表述为「部分结果（仅覆盖 N/M 条）」，严禁当作全表总计。",
  ].join(" "),
  inputSchema: z.object({
    sheetId: z.string().describe("目标数据表 record id，例如 sheet:claims"),
    groupBy: z.string().describe("分组字段的存储 key 或显示名，例如 review_status / 审查状态"),
    valueFields: z.array(z.string()).optional().describe("需要 SUM 的数值字段（key 或显示名）；缺省为该表全部数值字段"),
    scanLimit: z.number().int().min(1).max(MAX_AGGREGATE_SCAN_LIMIT).optional().describe(`扫描行数上限，默认 ${DEFAULT_AGGREGATE_SCAN_LIMIT}`),
  }),
  outputSchema: AggregateOutputSchema,
  execute: async ({ sheetId, groupBy, valueFields, scanLimit }, ctx) =>
    runBoundedTool("aggregateRecords", ctx as ToolRequestContext, async () => {
      const db = getSurrealSession(ctx as ToolRequestContext);
      const sheetResult = await db.query(
        `SELECT table_name, column_defs FROM $sheet LIMIT 1`,
        { sheet: new StringRecordId(sheetId) },
      );
      const sheetRow = firstStatementRows<{ table_name: string; column_defs?: unknown }>(sheetResult)[0];
      if (!sheetRow) {
        throw new Error(`找不到数据表定义: ${sheetId}`);
      }
      const tableName = sheetRow.table_name;
      const columns = readColumnDefs(sheetRow.column_defs);

      const groupColumn = resolveColumn(columns, groupBy);
      if (!groupColumn) {
        throw new Error(`分组字段不在该数据表的列定义里: ${groupBy}`);
      }
      if (!isSafeIdentifier(groupColumn.key)) {
        throw new Error(`分组字段名不合法: ${groupColumn.key}`);
      }

      const numericColumns = columns.filter((column) => NUMERIC_FIELD_TYPES.has(column.fieldType));
      const valueColumns: ColumnLike[] = [];
      if (valueFields && valueFields.length > 0) {
        for (const name of valueFields) {
          const column = resolveColumn(columns, name);
          // 未知字段直接报错：静默忽略会让模型把「没求和」当成「求和为 0」。
          if (!column) {
            throw new Error(`数值字段不在该数据表的列定义里: ${name}`);
          }
          // 非数值字段（文本/单选）不参与 SUM——返回值里的 valueFields 会如实列出参与求和的字段。
          if (!NUMERIC_FIELD_TYPES.has(column.fieldType)) continue;
          if (!valueColumns.some((item) => item.key === column.key)) valueColumns.push(column);
        }
      } else {
        valueColumns.push(...numericColumns);
      }

      const valueKeys = valueColumns.map((column) => column.key);
      for (const key of valueKeys) {
        if (!isSafeIdentifier(key)) {
          throw new Error(`数值字段名不合法: ${key}`);
        }
      }

      const limit = Math.min(scanLimit ?? DEFAULT_AGGREGATE_SCAN_LIMIT, MAX_AGGREGATE_SCAN_LIMIT);
      const projection = Array.from(new Set([groupColumn.key, ...valueKeys])).join(", ");

      // ① 全表行数（调用者权限范围内的可见行数）。
      const countResult = await db.query(
        `SELECT count() AS total FROM type::table($tb) GROUP ALL`,
        { tb: tableName },
      );
      const countRow = firstStatementRows<{ total?: unknown; count?: unknown }>(countResult)[0];
      const totalRows = toNumber(countRow?.total ?? countRow?.count) ?? 0;

      // ② 有界扫描：只取聚合需要的字段，超出上限即截断（并如实披露）。
      const rowsResult = await db.query(
        `SELECT ${projection} FROM type::table($tb) LIMIT $lim`,
        { tb: tableName, lim: limit },
      );
      const rows = firstStatementRows<Record<string, unknown>>(rowsResult);
      const scannedRows = rows.length;
      const truncated = scannedRows < totalRows;

      const aggregated = aggregateRows(rows, {
        groupKey: groupColumn.key,
        valueKeys,
      });

      // 分组字段是引用列时（按债权人汇总），把记录 id 解析成可辨识名称（JJI-010）。
      const referenceSpecs = new Map<string, ReferenceSpec>();
      if (groupColumn.fieldType === "reference" && groupColumn.referenceTable) {
        referenceSpecs.set(groupColumn.key, {
          table: groupColumn.referenceTable,
          ...(groupColumn.referenceDisplayKey ? { displayKey: groupColumn.referenceDisplayKey } : {}),
        });
      }
      // 分组上限：按记录数降序取前 N 组，其余如实计数（不静默丢组）。
      const orderedGroups = [...aggregated.groups].sort((a, b) => b.records - a.records);
      const visibleGroups = orderedGroups.slice(0, MAX_AGGREGATE_GROUPS);
      const groupsTruncated = orderedGroups.length > visibleGroups.length;

      const groupIds = visibleGroups.map((group) => group.key);
      const labels = referenceSpecs.size > 0
        ? await resolveReferenceLabels(db, groupIds, referenceSpecs)
        : new Map<string, string>();

      return {
        sheetId,
        tableName,
        groupBy: groupColumn.key,
        groupByLabel: groupColumn.label,
        valueFields: valueColumns.map((column) => ({ key: column.key, label: column.label })),
        totalRows,
        scannedRows,
        truncated,
        coverage: truncated ? ("partial" as const) : ("full" as const),
        coverageNotice: coverageNotice(scannedRows, totalRows),
        groups: visibleGroups.map((group) => ({
          key: group.key,
          label: labels.get(group.key) ?? group.key,
          records: group.records,
          sums: group.sums,
          missing: group.missing,
        })),
        groupCount: orderedGroups.length,
        groupsTruncated,
        totals: aggregated.totals,
        missingTotals: aggregated.missingTotals,
      };
    }),
});

export const AGGREGATE_TOOL_ID = "aggregateRecords";

/** 列定义 → 引用列规格（供其它工具复用）。 */
export function referenceSpecsForColumns(columns: readonly GridColumnDef[]): Map<string, ReferenceSpec> {
  return collectReferenceSpecs(
    columns.map((column) => ({
      key: column.key,
      field_type: column.fieldType,
      reference_table: column.referenceTable,
      reference_display_key: column.referenceDisplayKey,
    })),
  );
}
