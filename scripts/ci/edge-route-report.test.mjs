import assert from "node:assert/strict";
import test from "node:test";
import { formatReport, summarizeRows } from "./edge-route-report.mjs";

test("edge route rows aggregate by route and hour", () => {
  const rows = [
    { hour_ts: Date.UTC(2026, 11, 14, 0), route: "/health", requests: 60, err4xx: 0, err5xx: 0 },
    { hour_ts: Date.UTC(2026, 11, 14, 0), route: "/api/session/workspaces", requests: 20, err4xx: 1, err5xx: 0 },
    { hour_ts: Date.UTC(2026, 11, 14, 1), route: "/health", requests: 12.4 },
  ];
  const summary = summarizeRows(rows);
  assert.equal(summary.total, 92);
  assert.equal(summary.routes.get("/health").requests, 72);
  assert.equal(summary.routes.get("/health").maxHour, 60);
  assert.equal(summary.hours.get("2026-12-14T00:00:00Z").total, 80);
  const report = formatReport(rows, "2026-12-14T00:00:00Z", "2026-12-14T02:00:00Z");
  assert.match(report, /total_proxy_requests=92/);
  assert.match(report, /\/health: requests=72 max_hour=60 err4xx=0 err5xx=0/);
  assert.match(report, /2026-12-14T00:00:00Z total=80 \/health=60 \/api\/session\/workspaces=20/);
});

test("missing values are safe", () => {
  const summary = summarizeRows([{ route: undefined, hour_ts: undefined, requests: undefined }]);
  assert.equal(summary.total, 0);
  assert.equal(summary.routes.get("(unknown)").requests, 0);
  assert.equal(summary.hours.get("(unknown)").total, 0);
});
