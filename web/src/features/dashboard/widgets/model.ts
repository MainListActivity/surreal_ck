import type { DashboardNormalizedResult } from "@surreal-ck/shared/dto";
import { dashboardZh } from "../../../lib/i18n/dashboard.zh";

const DASHBOARD_PLACEHOLDER = "—";

/**
 * 图表分类配色：暖绿 / 陶土设计语言，与全站换肤 token 同源
 * （主绿 → 嫩芽绿 → 陶土橙 → 紫 → 深绿 → 浅陶土）。
 * 所有多色图表（柱状 / 饼图等）共用同一调色板，保持设计语言一致。
 */
export const CHART_PALETTE = [
  "#2f7a4c",
  "#6db87a",
  "#cc6b3a",
  "#8a5a8f",
  "#266340",
  "#e0a96d",
] as const;

export type DashboardWidgetModelInput = {
  title: string;
  displaySpec?: Record<string, unknown>;
};

export type KpiWidgetModel = {
  label: string;
  value: string;
  unit?: string;
};

export type CategoryChartRow = {
  key: string;
  label: string;
  value: number;
};

export type CategoryChartModel = {
  rows: CategoryChartRow[];
  emptyText: string;
};

export type PieChartRow = CategoryChartRow & {
  share: number;
  shareLabel: string;
};

export type PieChartModel = {
  rows: PieChartRow[];
  emptyText: string;
};

export type TimeSeriesChartRow = {
  x: string;
  y: number;
  series?: string;
};

export type TimeSeriesChartModel = {
  rows: TimeSeriesChartRow[];
  emptyText: string;
};

export type TableWidgetModel = {
  columns: Array<{ key: string; label: string }>;
  rows: Array<{ cells: string[] }>;
  emptyText: string;
};

export function toKpiWidgetModel(
  result: DashboardNormalizedResult | undefined,
  input: DashboardWidgetModelInput,
): KpiWidgetModel {
  if (!isSingleValueResult(result)) {
    return { label: input.title, value: DASHBOARD_PLACEHOLDER };
  }
  return {
    label: stringSetting(input.displaySpec, "metricLabel") ?? result.label ?? input.title,
    value: formatCellValue(result.value) || DASHBOARD_PLACEHOLDER,
    ...(result.unit ? { unit: result.unit } : {}),
  };
}

export function toCategoryChartModel(
  result: DashboardNormalizedResult | undefined,
  emptyText: string = dashboardZh.noData,
): CategoryChartModel {
  if (!isCategoryBreakdownResult(result)) return { rows: [], emptyText };
  return {
    rows: result.rows.map((row) => ({
      key: row.key,
      label: row.label,
      value: toFiniteNumber(row.value),
    })),
    emptyText,
  };
}

export function toTableWidgetModel(
  result: DashboardNormalizedResult | undefined,
  emptyText: string = dashboardZh.noData,
): TableWidgetModel {
  if (!isTableRowsResult(result)) return { columns: [], rows: [], emptyText };
  return {
    columns: result.columns,
    rows: result.rows.map((row) => ({
      cells: result.columns.map((column) => formatCellValue(row[column.key])),
    })),
    emptyText,
  };
}

export function toTimeSeriesChartModel(
  result: DashboardNormalizedResult | undefined,
  emptyText: string = dashboardZh.noData,
): TimeSeriesChartModel {
  if (!isTimeSeriesResult(result)) return { rows: [], emptyText };
  return {
    rows: result.rows.map((row) => ({
      x: row.x,
      y: toFiniteNumber(row.y),
      ...(row.series ? { series: row.series } : {}),
    })),
    emptyText,
  };
}

export function toPieChartModel(
  result: DashboardNormalizedResult | undefined,
  emptyText: string = dashboardZh.noData,
): PieChartModel {
  const rows = toCategoryChartModel(result).rows;
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  return {
    rows: rows.map((row) => {
      const share = total > 0 ? row.value / total : 0;
      return {
        ...row,
        share,
        shareLabel: formatPercent(share),
      };
    }),
    emptyText,
  };
}

function isSingleValueResult(
  result: DashboardNormalizedResult | undefined,
): result is Extract<DashboardNormalizedResult, { value: unknown }> {
  return !!result && "value" in result;
}

function isCategoryBreakdownResult(
  result: DashboardNormalizedResult | undefined,
): result is Extract<DashboardNormalizedResult, { rows: Array<{ value: number }> }> {
  if (!result || !("rows" in result) || !Array.isArray(result.rows)) return false;
  const [first] = result.rows;
  return !first || "value" in first;
}

function isTimeSeriesResult(
  result: DashboardNormalizedResult | undefined,
): result is Extract<DashboardNormalizedResult, { rows: Array<{ x: string; y: number }> }> {
  if (!result || !("rows" in result) || !Array.isArray(result.rows)) return false;
  const [first] = result.rows;
  return !first || ("x" in first && "y" in first);
}

function isTableRowsResult(
  result: DashboardNormalizedResult | undefined,
): result is Extract<DashboardNormalizedResult, { columns: Array<{ key: string; label: string }> }> {
  return !!result && "columns" in result && Array.isArray(result.columns) && Array.isArray(result.rows);
}

function toFiniteNumber(value: unknown): number {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

function formatPercent(value: number): string {
  const percent = value * 100;
  const rounded = Math.round(percent * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

function stringSetting(settings: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = settings?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}
