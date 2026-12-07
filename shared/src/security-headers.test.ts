import { expect, test } from "bun:test";
import { createDeliveryUploadHandler } from "./delivery-upload-service";
import { API_CSP_REPORT_ONLY, applySecurityHeaders } from "./security-headers";

test("安全基线头不覆盖路由已有值", () => {
  const headers = new Headers({ "referrer-policy": "no-referrer" });
  applySecurityHeaders(headers);
  expect(headers.get("strict-transport-security")).toBe("max-age=31536000");
  expect(headers.get("referrer-policy")).toBe("no-referrer");
  expect(headers.get("content-security-policy-report-only")).toBe(API_CSP_REPORT_ONLY);
});

test("交付上传公开响应带安全基线头，CORS 仍只放行配置源", async () => {
  const handler = createDeliveryUploadHandler({
    vault: { recipient: async () => "", store: async () => false },
    control: { authorizeUpload: async () => null, acceptUpload: async () => false },
    allowedOrigin: "https://app.test",
  });
  const response = await handler(new Request("https://upload.test/credentials/missing", {
    method: "OPTIONS",
    headers: { origin: "https://app.test" },
  }));
  expect(response.headers.get("access-control-allow-origin")).toBe("https://app.test");
  expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("content-security-policy-report-only"))
    .toBe(`${API_CSP_REPORT_ONLY}; report-uri https://app.test/api/public/csp-report; report-to csp`);
  expect(response.headers.get("reporting-endpoints")).toBe('csp="https://app.test/api/public/csp-report"');
});
