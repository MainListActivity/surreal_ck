import assert from "node:assert/strict";
import test from "node:test";
import { formatReport, summarizeRows } from "./worker-usage-report.mjs";

test("worker usage rows aggregate by script and hour", () => {
  const rows = [
    { dimensions: { scriptName: "ma-auth", datetimeHour: "2026-12-14T00:00:00Z" }, sum: { requests: 100, subrequests: 5, errors: 1 } },
    { dimensions: { scriptName: "edge", datetimeHour: "2026-12-14T00:00:00Z" }, sum: { requests: 40 } },
    { dimensions: { scriptName: "ma-auth", datetimeHour: "2026-12-14T01:00:00Z" }, sum: { requests: 90.4 } },
  ];
  const summary = summarizeRows(rows);
  assert.equal(summary.total, 230);
  assert.equal(summary.scripts.get("ma-auth").requests, 190);
  assert.equal(summary.scripts.get("ma-auth").maxHour, 100);
  assert.equal(summary.hours.get("2026-12-14T00:00:00Z").total, 140);
  const report = formatReport(rows, "2026-12-14T00:00:00Z", "2026-12-14T02:00:00Z");
  assert.match(report, /total_requests=230/);
  assert.match(report, /ma-auth: requests=190 max_hour=100 errors=1 subrequests=5/);
  assert.match(report, /2026-12-14T00:00:00Z total=140 ma-auth=100 edge=40/);
});

test("missing dimensions and values are safe", () => {
  const summary = summarizeRows([{ dimensions: {}, sum: {} }]);
  assert.equal(summary.total, 0);
  assert.equal(summary.scripts.get("(unknown)").requests, 0);
});
