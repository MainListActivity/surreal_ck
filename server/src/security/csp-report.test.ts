import { describe, expect, test } from "bun:test";
import {
  cspReportAcceptedContentType,
  hostFromOriginHeader,
  normalizeCspReports,
  sanitizeBlockedUri,
} from "./csp-report";

describe("CSP 报告规范化", () => {
  test("report-uri 旧格式只保留文档 host、directive 与 blocked origin", () => {
    const reports = normalizeCspReports({
      "csp-report": {
        "document-uri": "https://l.maplayer.top/workspaces/acme?token=secret#frag",
        "violated-directive": "script-src-elem 'unsafe-inline'",
        "effective-directive": "script-src-elem",
        "blocked-uri": "https://cdn.example.net/path/app.js?token=secret#frag",
        sample: "alert(1)",
        "original-policy": "default-src 'self'",
      },
    });
    expect(reports).toEqual([{
      sourceHost: "l.maplayer.top",
      directive: "script-src-elem",
      blockedUri: "https://cdn.example.net",
    }]);
    expect(JSON.stringify(reports)).not.toContain("secret");
    expect(JSON.stringify(reports)).not.toContain("alert");
  });

  test("report-to application/reports+json 批式数组可解析多条", () => {
    const reports = normalizeCspReports([
      {
        type: "csp-violation",
        url: "https://www.maplayer.top/zh/?campaign=secret",
        body: {
          documentURL: "https://www.maplayer.top/zh/?campaign=secret",
          effectiveDirective: "script-src-elem",
          blockedURL: "inline",
          sample: "console.log('do not store')",
        },
      },
      {
        type: "csp-violation",
        url: "https://www.maplayer.top/zh/",
        body: {
          documentURL: "https://www.maplayer.top/zh/",
          effectiveDirective: "img-src",
          blockedURL: "data:image/png;base64,user-controlled",
        },
      },
    ]);
    expect(reports).toEqual([
      { sourceHost: "www.maplayer.top", directive: "script-src-elem", blockedUri: "inline" },
      { sourceHost: "www.maplayer.top", directive: "img-src", blockedUri: "data" },
    ]);
  });

  test("report-to 外层 url 与 documentURL host 不一致时丢弃", () => {
    expect(normalizeCspReports([{
      type: "csp-violation",
      url: "https://www.maplayer.top/",
      body: {
        documentURL: "https://l.maplayer.top/",
        effectiveDirective: "script-src",
        blockedURL: "inline",
      },
    }])).toEqual([]);
  });

  test("拒绝带凭据或非 http(s) 的文档 URL", () => {
    expect(normalizeCspReports({
      "csp-report": {
        "document-uri": "https://user:pass@l.maplayer.top/",
        "violated-directive": "script-src",
        "blocked-uri": "inline",
      },
    })).toEqual([]);
    expect(normalizeCspReports({
      "csp-report": {
        "document-uri": "file:///tmp/index.html",
        "violated-directive": "script-src",
        "blocked-uri": "inline",
      },
    })).toEqual([]);
  });

  test("blocked URI 非归类值只保留 scheme 或 other，不留路径与标识", () => {
    expect(sanitizeBlockedUri("inline")).toBe("inline");
    expect(sanitizeBlockedUri("blob:https://l.maplayer.top/uuid-user-controlled")).toBe("blob");
    expect(sanitizeBlockedUri("chrome-extension://abcdef/user.js")).toBe("chrome-extension");
    expect(sanitizeBlockedUri("not a url with spaces/user")).toBe("other");
    expect(sanitizeBlockedUri(`https://${"a".repeat(260)}.example/`)).toBe("overlong");
  });

  test("Origin 必须是单一 http(s) origin", () => {
    expect(hostFromOriginHeader("https://www.maplayer.top")).toBe("www.maplayer.top");
    expect(hostFromOriginHeader("https://www.maplayer.top/")).toBe("www.maplayer.top");
    expect(hostFromOriginHeader("null")).toBeNull();
    expect(hostFromOriginHeader("https://www.maplayer.top/path")).toBeNull();
  });

  test("只接受两种 CSP 报告 content-type", () => {
    expect(cspReportAcceptedContentType("application/csp-report")).toBe(true);
    expect(cspReportAcceptedContentType("application/reports+json; charset=utf-8")).toBe(true);
    expect(cspReportAcceptedContentType("application/json")).toBe(false);
    expect(cspReportAcceptedContentType(undefined)).toBe(false);
  });
});
