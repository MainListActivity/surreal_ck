/** 所有 HTTP 面通用的低风险响应头；HSTS 只在 TLS 入口被浏览器采纳。 */
export const BASELINE_SECURITY_HEADERS = {
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "geolocation=(), usb=(), bluetooth=(), serial=(), hid=(), browsing-topics=()",
} as const;

/** JSON/API 响应不渲染可信 HTML；先 Report-Only，等前端 CSP 证据充分后再分别收紧。 */
export const API_CSP_REPORT_ONLY = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
export const CSP_REPORT_GROUP = "csp";

export function cspWithReporting(policy: string, reportEndpoint: string | null | undefined): string {
  if (!reportEndpoint) return policy;
  return `${policy}; report-uri ${reportEndpoint}; report-to ${CSP_REPORT_GROUP}`;
}

export function applySecurityHeaders(headers: Headers, options: {
  cspReportOnly?: string | null;
  reportEndpoint?: string | null;
} = {}): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  const baseCsp = options.cspReportOnly === undefined ? API_CSP_REPORT_ONLY : options.cspReportOnly;
  const csp = baseCsp ? cspWithReporting(baseCsp, options.reportEndpoint) : "";
  if (csp && !headers.has("content-security-policy-report-only")) {
    headers.set("content-security-policy-report-only", csp);
  }
  if (csp && options.reportEndpoint && !headers.has("reporting-endpoints")) {
    headers.set("reporting-endpoints", `${CSP_REPORT_GROUP}="${options.reportEndpoint}"`);
  }
}
