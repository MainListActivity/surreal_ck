import type { dashboardQueryZh } from "./dashboard-query.zh";

export const dashboardQueryEn = {
  selectTable: "Select at least one table.",
  invalidTable: "Invalid table name",
  metricMissing: "Select a metric.",
  invalidMetricField: "Invalid metric field",
  metricNeedsField: "Select a field for this calculation.",
  invalidDimension: "Invalid grouping field",
  invalidFilter: "Invalid filter field",
  invalidSort: "Invalid sort field",
  distinctNeedsField: "Select a field to count distinct values.",
  records: "Record count",
  distinct: "Distinct count",
  sum: "Sum",
  average: "Average",
  minimum: "Minimum",
  maximum: "Maximum",
  chooseColumn: "Select at least one field to display in the table.",
  invalidColumn: "Invalid table field",
  unsupportedMetric: (op: string) => `Unsupported metric: ${op}`,
} satisfies typeof dashboardQueryZh;
