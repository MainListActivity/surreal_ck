import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
const asset404 = readFileSync(new URL("../public/assets/404.html", import.meta.url), "utf8");

test("应用 Pages 全局安全头与 CSP Report-Only 覆盖 OIDC、Turnstile 与 WSS 直连", () => {
  expect(headers).toContain("/*\n  Strict-Transport-Security: max-age=31536000\n");
  expect(headers).toContain("X-Content-Type-Options: nosniff");
  expect(headers).toContain("Permissions-Policy: geolocation=()");
  const csp = headers.match(/Content-Security-Policy-Report-Only: ([^\n]+)/u)?.[1] ?? "";
  for (const required of [
    "default-src 'self'",
    "https://static.cloudflareinsights.com",
    "https://cloudflareinsights.com",
    "https://challenges.cloudflare.com",
    "https://o.maplayer.top",
    "wss://data.maplayer.top",
    "wss://l.maplayer.top",
    "https://delivery-upload.maplayer.top",
    "frame-ancestors 'self' https://www.maplayer.top",
    "report-uri https://l.maplayer.top/api/public/csp-report",
    "report-to csp",
  ]) expect(csp).toContain(required);
  expect(headers).toContain('Reporting-Endpoints: csp="https://l.maplayer.top/api/public/csp-report"');
  expect(headers).toContain("! Access-Control-Allow-Origin");
  expect(headers.indexOf("! Access-Control-Allow-Origin")).toBeLessThan(headers.indexOf("/.well-known/oauth-protected-resource*"));
  for (const line of headers.split("\n")) expect(line.length).toBeLessThanOrEqual(2000);
});

test("静态资源目录有局部 404，缺失 sourcemap 不落回 SPA HTML", () => {
  expect(asset404).toContain("404");
  expect(asset404).not.toMatch(/stack|surrealdb|node_modules|127\.0\.0\.1/iu);
});
