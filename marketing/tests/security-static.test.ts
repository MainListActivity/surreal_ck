import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import worker from "../src/edge/worker";

const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");

test("营销站静态 _headers 与边缘 Worker CSP 一致，默认跨域头被移除", async () => {
  const csp = headers.match(/Content-Security-Policy-Report-Only: ([^\n]+)/u)?.[1] ?? "";
  expect(csp).toContain("https://cdn.paddle.com");
  expect(csp).toContain("https://static.cloudflareinsights.com");
  expect(csp).toContain("https://cloudflareinsights.com");
  expect(csp).toContain("https://challenges.cloudflare.com");
  expect(csp).toContain("report-uri https://l.maplayer.top/api/public/csp-report");
  expect(csp).toContain("report-to csp");
  expect(headers).toContain('Reporting-Endpoints: csp="https://l.maplayer.top/api/public/csp-report"');
  expect(headers).toContain("! Access-Control-Allow-Origin");
  for (const line of headers.split("\n")) expect(line.length).toBeLessThanOrEqual(2000);

  const response = await worker.fetch(new Request("https://www.maplayer.top/"), {
    ASSETS: { fetch: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }) },
  });
  expect(response.headers.get("content-security-policy-report-only")).toBe(csp);
});
