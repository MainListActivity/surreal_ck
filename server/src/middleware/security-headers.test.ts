import { expect, test } from "bun:test";
import { Hono } from "hono";
import { HttpError } from "../http-error";
import type { AppBindings } from "../hono-types";
import { handleError } from "./error";
import { securityHeaders } from "./security-headers";

function app() {
  return new Hono<AppBindings>()
    .onError(handleError)
    .use("*", securityHeaders)
    .get("/ok", c => c.json({ ok: true }))
    .get("/fail", () => { throw new HttpError(400, "fixture", "fixture"); });
}

test("API 成功与错误响应都带安全基线头和 CSP Report-Only", async () => {
  for (const path of ["/ok", "/fail"]) {
    const response = await app().request(path);
    expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("permissions-policy")).toContain("geolocation=()");
    expect(response.headers.get("content-security-policy-report-only")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("content-security-policy-report-only")).toContain("report-uri http://localhost/api/public/csp-report");
    expect(response.headers.get("content-security-policy-report-only")).toContain("report-to csp");
    expect(response.headers.get("reporting-endpoints")).toBe('csp="http://localhost/api/public/csp-report"');
  }
});
