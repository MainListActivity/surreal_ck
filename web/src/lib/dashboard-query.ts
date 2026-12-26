import { Decimal } from "surrealdb";
import { formatDateValue, isCalendarDateFormat, CALENDAR_DATE_REVIEW, CALENDAR_DATE_EMPTY } from "@surreal-ck/shared/date-format";
import { calendarDateFilter, calendarDateBucket, calendarDateSortRank } from "./calendar-date-filter";
import { editorRuntime } from "./i18n/editor-runtime";
import { currentLocale } from "./i18n/locale";
import { dashboardQueryEn } from "./i18n/dashboard-query.en";
import { professionalOptionLabel } from "./professional-field-label";
import { dashboardQueryZh } from "./i18n/dashboard-query.zh";
import type {
  DashboardBuilderSpec,
  DashboardNormalizedResult,
  DashboardPreviewResponse,
  DashboardResultContract,
  DashboardViewType,
  GridColumnDef,
} from "@surreal-ck/shared/dto";
import type { DashboardWidget } from "./dashboard-data";
import type { SurrealConn } from "./surreal";

export type DashboardCompiledWidgetQuery = {
  sql: string;
  bindings: Record<string, unknown>;
  sourceTables: string[];
  dependencies: string[];
  resultContract: DashboardResultContract;
  viewType: DashboardViewType;
  displaySpec: Record<string, unknown>;
};

export type DashboardWidgetQueryInput =
  | DashboardBuilderSpec
  | Pick<DashboardWidget, "spec" | "viewType" | "display">;

const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function validateDashboardWidgetSpec(spec: DashboardBuilderSpec): void {
  if (!Array.isArray(spec.sourceTables) || spec.sourceTables.length === 0) {
    throw new Error(queryCopy().selectTable);
  }
  for (const table of spec.sourceTables) {
    assertSafeIdentifier(table, queryCopy().invalidTable);
  }
  assertSafeIdentifier(spec.baseTable, queryCopy().invalidTable);
  if (!spec.metric?.op) {
    throw new Error(queryCopy().metricMissing);
  }
  if (spec.metric.field) {
    assertSafeIdentifier(spec.metric.field, queryCopy().invalidMetricField);
  }
  if (spec.metric.op !== "count" && !spec.metric.field) {
    throw new Error(queryCopy().metricNeedsField);
  }
  for (const dimension of spec.dimensions ?? []) {
    assertSafeIdentifier(dimension.field, queryCopy().invalidDimension);
  }
  for (const filter of spec.filters ?? []) {
    assertSafeIdentifier(filter.field, queryCopy().invalidFilter);
  }
  if (spec.sort) {
    assertSafeIdentifier(spec.sort.field, queryCopy().invalidSort);
  }
}

export function compileDashboardWidgetQuery(
  input: DashboardWidgetQueryInput,
  columns: readonly GridColumnDef[] = [],
): DashboardCompiledWidgetQuery {
  const { spec, viewType, display } = normalizeQueryInput(input);
  validateDashboardWidgetSpec(spec);
  const sourceTables = spec.sourceTables.length ? spec.sourceTables : [spec.baseTable];
  const dimension = spec.dimensions?.[0];
  const displayField = (key: string | undefined) => columns.find((column) => column.key === key)?.label ?? key;
  const limit = normalizeLimit(spec.limit);
  const bindings: Record<string, unknown> = { tb: spec.baseTable };
  const calendars = new Map(columns
    .filter((col) => col.fieldType === "date" && isCalendarDateFormat(col.dateFormat))
    .map((col) => [col.key, col]));
  const where = compileWhere(spec.filters ?? [], bindings, calendars);
  if (viewType === "table") {
    const columns = normalizeTableColumns(display);
    const projected = columns.map((column) => column.key);
    if (spec.sort && !projected.includes(spec.sort.field)) projected.push(spec.sort.field);
    const rank = spec.sort && calendars.has(spec.sort.field);
    let alias = "_calendar_sort";
    while (projected.includes(alias)) alias += "_";
    if (rank) projected.push(`${calendarDateSortRank(spec.sort!.field)} AS ${alias}`);
    const orderBy = spec.sort
      ? ` ORDER BY ${rank ? alias + " ASC, " : ""}${spec.sort.field} ${spec.sort.direction.toUpperCase()}`
      : "";
    return {
      sql: `SELECT ${projected.join(", ")} FROM type::table($tb)${where}${orderBy} LIMIT ${limit}`,
      bindings,
      sourceTables,
      dependencies: Array.from(new Set([spec.baseTable, ...sourceTables])),
      resultContract: "table_rows",
      viewType,
      displaySpec: withDisplay(display, { columns }),
    };
  }
  if (dimension?.bucket) {
    const bucketSql = compileBucketExpr(dimension.field, dimension.bucket, calendars.has(dimension.field));
    const metricSql = compileMetricExpr(spec.metric);
    const orderBy = compileOrderBy(spec.sort, "x", "asc", {
      [dimension.field]: "x",
      value: "y",
      y: "y",
      x: "x",
    });
    return {
      sql: `SELECT ${bucketSql} AS x, ${metricSql} AS y FROM type::table($tb)${where} GROUP BY x ${orderBy} LIMIT ${limit}`,
      bindings,
      sourceTables,
      dependencies: Array.from(new Set([spec.baseTable, ...sourceTables])),
      resultContract: "time_series",
      viewType: viewType ?? "line",
      displaySpec: withDisplay(display, {
        xLabel: displayField(dimension.field),
        yLabel: metricLabel(spec.metric.op, displayField(spec.metric.field)),
      }),
    };
  }
  if (dimension && !dimension.bucket) {
    const metricSql = compileMetricExpr(spec.metric);
    const calendar = calendars.get(dimension.field);
    const orderBy = compileOrderBy(spec.sort, "value", "desc", {
      [dimension.field]: calendar ? "key" : dimension.field,
      key: "key",
      label: calendar ? "key" : "label",
      value: "value",
    });
    const expression = calendar ? compileBucketExpr(dimension.field, "day", true) : dimension.field;
    const projection = calendar
      ? `${expression} AS key`
      : `${expression} AS key, string::concat(${expression} ?? '') AS label`;
    return {
      sql: `SELECT ${projection}, ${metricSql} AS value FROM type::table($tb)${where} GROUP BY ${calendar ? "key" : dimension.field} ${orderBy} LIMIT ${limit}`,
      bindings,
      sourceTables,
      dependencies: Array.from(new Set([spec.baseTable, ...sourceTables])),
      resultContract: "category_breakdown",
      viewType: viewType ?? "bar",
      displaySpec: withDisplay(display, {
        categoryLabel: displayField(dimension.field),
        metricLabel: metricLabel(spec.metric.op, displayField(spec.metric.field)),
      }),
    };
  }

  if (spec.metric.op === "count_distinct") {
    const field = spec.metric.field;
    if (!field) throw new Error(queryCopy().distinctNeedsField);
    return {
      sql: `SELECT count() AS value FROM (SELECT ${field} FROM type::table($tb)${where} GROUP BY ${field}) GROUP ALL LIMIT 1`,
      bindings,
      sourceTables,
      dependencies: Array.from(new Set([spec.baseTable, ...sourceTables])),
      resultContract: "single_value",
      viewType: viewType ?? "kpi",
      displaySpec: withDisplay(display, {
        metricLabel: metricLabel(spec.metric.op, displayField(field)),
      }),
    };
  }

  const metricSql = compileMetricExpr(spec.metric);
  return {
    sql: `SELECT ${metricSql} AS value FROM type::table($tb)${where} GROUP ALL LIMIT 1`,
    bindings,
    sourceTables,
    dependencies: Array.from(new Set([spec.baseTable, ...sourceTables])),
    resultContract: "single_value",
    viewType: viewType ?? "kpi",
    displaySpec: withDisplay(display, {
      metricLabel: metricLabel(spec.metric.op, displayField(spec.metric.field)),
    }),
  };
}

export async function runDashboardWidgetQuery(
  conn: SurrealConn,
  input: DashboardWidgetQueryInput,
  columns: readonly GridColumnDef[] = [],
): Promise<DashboardPreviewResponse> {
  const compiled = compileDashboardWidgetQuery(input, columns);
  const started = performance.now();
  const rows = await conn.query<Record<string, unknown>>(compiled.sql, compiled.bindings);
  const durationMs = Math.round(performance.now() - started);
  const result = normalizeDashboardResult(rows, compiled.resultContract, compiled.displaySpec, columns, normalizeQueryInput(input).spec.dimensions?.[0]?.field, normalizeQueryInput(input).spec.baseTable);
  return {
    sql: compiled.sql,
    sourceTables: compiled.sourceTables,
    dependencies: compiled.dependencies,
    durationMs,
    rowsCount: countRows(result, compiled.resultContract),
    result,
    resultMeta: { contract: compiled.resultContract, viewType: compiled.viewType },
    sqlHash: hashSql(compiled.sql),
  };
}

function normalizeQueryInput(input: DashboardWidgetQueryInput): {
  spec: DashboardBuilderSpec;
  viewType?: DashboardViewType;
  display?: Record<string, unknown>;
} {
  if ("spec" in input) {
    return { spec: input.spec, viewType: input.viewType, display: input.display };
  }
  return { spec: input };
}

function withDisplay(
  display: Record<string, unknown> | undefined,
  defaults: Record<string, unknown>,
): Record<string, unknown> {
  return { ...defaults, ...(display ?? {}) };
}

function normalizeDashboardResult(
  rows: Array<Record<string, unknown>>,
  contract: DashboardResultContract,
  displaySpec: Record<string, unknown>,
  columns: readonly GridColumnDef[] = [],
  dimensionField?: string,
  tableName?: string,
): DashboardNormalizedResult {
  const calendar = columns.find((col) => col.key === dimensionField && col.fieldType === "date" && isCalendarDateFormat(col.dateFormat));
  const label = (key: unknown): string => key === CALENDAR_DATE_REVIEW ? editorRuntime().calendarDateReview
    : key === CALENDAR_DATE_EMPTY ? editorRuntime().ungrouped
    : String(key ?? "");
  if (contract === "category_breakdown") {
    return {
      rows: rows.map((row, idx) => ({
        key: String(row.key ?? row.label ?? idx),
        label: calendar ? formatDateValue(row.key, calendar.dateFormat) || label(row.key) : professionalOptionLabel(tableName, dimensionField, String(row.label ?? row.key ?? idx), currentLocale.current),
        value: toFiniteNumber(row.value),
      })),
    };
  }
  if (contract === "time_series") {
    return {
      rows: rows.map((row) => ({
        x: calendar ? label(row.x ?? row.date ?? row.label) : String(row.x ?? row.date ?? row.label ?? ""),
        y: toFiniteNumber(row.y ?? row.value),
        ...(row.series ? { series: String(row.series) } : {}),
      })),
    };
  }
  if (contract !== "single_value") {
    const tableColumns = Array.isArray(displaySpec.columns)
      ? displaySpec.columns.filter(isTableColumn)
      : [];
    const calendarColumns = columns.filter((col) => col.fieldType === "date" && isCalendarDateFormat(col.dateFormat));
    return {
      columns: tableColumns,
      rows: calendarColumns.length ? rows.map((row) => {
        const formatted = { ...row };
        for (const col of calendarColumns) {
          if (col.key in formatted) formatted[col.key] = formatDateValue(row[col.key], col.dateFormat, editorRuntime().calendarDateReview);
        }
        return formatted;
      }) : rows,
    };
  }
  const row = rows[0] ?? {};
  const value = row.value ?? firstScalarValue(row);
  return {
    value: value instanceof Decimal ? value.toString() : value as string | number | boolean | null,
    ...(typeof displaySpec.metricLabel === "string" ? { label: displaySpec.metricLabel } : {}),
  };
}

function firstScalarValue(row: Record<string, unknown>): unknown {
  for (const value of Object.values(row)) {
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
  }
  return null;
}

function countRows(
  result: DashboardNormalizedResult,
  contract: DashboardResultContract,
): number {
  if (contract === "single_value") return 1;
  if ("rows" in result) return result.rows.length;
  return 0;
}

/** 指标的显示标签；编译器 displaySpec 与 builder 自动标题共用同一份词汇。 */
export function metricLabel(op: DashboardBuilderSpec["metric"]["op"], field?: string): string {
  if (op === "count") return queryCopy().records;
  if (op === "count_distinct") return field ? `${field} ${queryCopy().distinct}` : queryCopy().distinct;
  if (op === "sum") return field ? `${field} ${queryCopy().sum}` : queryCopy().sum;
  const label = ({ avg: queryCopy().average, min: queryCopy().minimum, max: queryCopy().maximum })[op];
  return field ? `${field} ${label}` : label;
}

function compileMetricExpr(metric: DashboardBuilderSpec["metric"]): string {
  if (metric.op === "count") return "count()";
  if (!metric.field) throw new Error(queryCopy().metricNeedsField);
  return compileAggregate(metric.op, metric.field);
}

function compileAggregate(op: DashboardBuilderSpec["metric"]["op"], field: string): string {
  switch (op) {
    case "sum":
      return `math::sum(${field})`;
    case "avg":
      return `math::mean(${field})`;
    case "min":
      return `math::min(${field})`;
    case "max":
      return `math::max(${field})`;
    case "count_distinct":
      return `count(array::distinct(array::group(${field})))`;
    default:
      throw new Error(queryCopy().unsupportedMetric(op));
  }
}

function normalizeLimit(limit?: number): number {
  return Math.max(1, Math.min(limit ?? 20, 200));
}

function compileOrderBy(
  sort: DashboardBuilderSpec["sort"] | undefined,
  fallbackField: string,
  fallbackDirection: "asc" | "desc",
  aliases: Record<string, string> = {},
): string {
  const field = sort ? aliases[sort.field] ?? fallbackField : fallbackField;
  const direction = (sort?.direction ?? fallbackDirection).toUpperCase();
  return `ORDER BY ${field} ${direction}`;
}

function compileBucketExpr(
  field: string,
  bucket: NonNullable<NonNullable<DashboardBuilderSpec["dimensions"]>[number]["bucket"]>,
  calendar = false,
): string {
  const format = {
    day: "%Y-%m-%d",
    week: "%G-W%V",
    month: "%Y-%m",
    year: "%Y",
  }[bucket];
  return calendar ? calendarDateBucket(field, format) : `time::format(${field}, ${JSON.stringify(format)})`;
}

const FILTER_COMPARATORS = {
  eq: "=",
  neq: "!=",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
} as const;

function compileWhere(
  filters: NonNullable<DashboardBuilderSpec["filters"]>,
  bindings: Record<string, unknown>,
  calendars: ReadonlyMap<string, GridColumnDef> = new Map(),
): string {
  const pieces: string[] = [];
  for (const filter of filters) {
    const column = calendars.get(filter.field);
    const calendar = column && calendarDateFilter(column.key, filter.op, filter.value, `f${pieces.length}`, bindings);
    if (calendar) {
      pieces.push(calendar);
      continue;
    }
    switch (filter.op) {
      case "is_null":
        pieces.push(`${filter.field} IS NULL`);
        break;
      case "is_not_null":
        pieces.push(`${filter.field} IS NOT NULL`);
        break;
      case "in":
        if (Array.isArray(filter.value) && filter.value.length) {
          const key = `f${pieces.length}`;
          bindings[key] = filter.value;
          pieces.push(`${filter.field} INSIDE $${key}`);
        }
        break;
      case "contains":
        if (hasFilterValue(filter.value)) {
          const key = `f${pieces.length}`;
          bindings[key] = filter.value;
          pieces.push(`${filter.field} CONTAINS $${key}`);
        }
        break;
      default: {
        const op = FILTER_COMPARATORS[filter.op];
        if (op && hasFilterValue(filter.value)) {
          const key = `f${pieces.length}`;
          bindings[key] = filter.value;
          pieces.push(`${filter.field} ${op} $${key}`);
        }
      }
    }
  }
  return pieces.length ? ` WHERE ${pieces.join(" AND ")}` : "";
}

function hasFilterValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function normalizeTableColumns(
  display: Record<string, unknown> | undefined,
): Array<{ key: string; label: string }> {
  const columns = Array.isArray(display?.columns)
    ? display.columns.filter(isTableColumn)
    : [];
  if (columns.length === 0) throw new Error(queryCopy().chooseColumn);
  for (const column of columns) assertSafeIdentifier(column.key, queryCopy().invalidColumn);
  return columns;
}

function isTableColumn(value: unknown): value is { key: string; label: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const column = value as Record<string, unknown>;
  return typeof column.key === "string" && typeof column.label === "string";
}

function assertSafeIdentifier(value: string, message: string): void {
  if (!SAFE_IDENTIFIER.test(value)) {
    throw new Error(`${message}: ${value}`);
  }
}

function toFiniteNumber(value: unknown): number {
  if (value instanceof Decimal) value = value.toString();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function hashSql(sql: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < sql.length; i += 1) {
    hash ^= sql.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function queryCopy() {
  return currentLocale.current === "en" ? dashboardQueryEn : dashboardQueryZh;
}
