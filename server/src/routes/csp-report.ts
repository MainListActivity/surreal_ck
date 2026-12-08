import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CSP_REPORT_PATH } from "@surreal-ck/shared/public-entry";
import { env } from "../env";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requirePlatformOperator } from "../ops/operator-auth";
import { publicRequestHost } from "../public-entry/protection";
import {
  cspReportAcceptedContentType,
  normalizeCspReports,
  parseOriginHeader,
} from "../security/csp-report";
import {
  CSP_REPORT_MAX_ROWS,
  CSP_REPORT_RETENTION_DAYS,
  SurrealCspReportAggregateStore,
  type CspReportAggregateStore,
} from "../security/csp-report-store";

const MAX_REPORT_BYTES = 16 * 1024;
const SUMMARY_DEFAULT_LIMIT = 200;
const SUMMARY_MAX_LIMIT = 500;

function originHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase().replace(/\.$/u, "");
  } catch {
    return null;
  }
}

function allowedHosts(c: Context<AppBindings>, configured?: readonly string[]): ReadonlySet<string> {
  if (configured?.length) return new Set(configured.map((host) => host.toLowerCase().replace(/\.$/u, "")));
  const hosts = new Set<string>([publicRequestHost(c)]);
  const trialHost = originHost(env.TRIAL_REQUEST_ORIGIN);
  if (trialHost) hosts.add(trialHost);
  return hosts;
}

function allowedExactOrigin(originHeader: string | undefined, allowed: ReadonlySet<string>): string | null {
  const parsed = parseOriginHeader(originHeader);
  if (!parsed || !allowed.has(parsed.host)) return null;
  const insecureLocal = parsed.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/u.test(parsed.host);
  if (parsed.protocol !== "https:" && !insecureLocal) return null;
  return parsed.origin;
}

/**
 * CSP 报告公开收集端点。浏览器 report 请求本质上不可认证，因此这里只做三层降噪：
 * 严格 content-type/体积与既有公开入口限流、只允许本站宿主、写入前裁剪为聚合维度。
 * report-to 的 CORS 只精确放行本站 Origin 且不带凭据；报告原文、sample、policy、URL 路径/查询串不写入日志或数据库。
 */
export function createCspReportRoutes(input: Readonly<{
  store?: CspReportAggregateStore;
  allowedHosts?: readonly string[];
}> = {}) {
  const store = input.store ?? new SurrealCspReportAggregateStore();
  return new Hono<AppBindings>()
    .options(CSP_REPORT_PATH, (c) => {
      const allowed = allowedHosts(c, input.allowedHosts);
      const origin = allowedExactOrigin(c.req.header("origin"), allowed);
      if (!origin) throw new HttpError(403, "csp-report-source-denied", "只接受本站 CSP 报告");
      // report-to 跨源上传会走 CORS preflight；只精确放行本站 Origin，永不带凭据。
      c.header("access-control-allow-origin", origin);
      c.header("access-control-allow-methods", "POST, OPTIONS");
      c.header("access-control-allow-headers", "Content-Type");
      c.header("access-control-max-age", "600");
      c.header("vary", "Origin");
      return c.body(null, 204);
    })
    .post(CSP_REPORT_PATH, bodyLimit({
      maxSize: MAX_REPORT_BYTES,
      onError: () => {
        throw new HttpError(413, "csp-report-too-large", "CSP 报告请求体过大");
      },
    }), async (c) => {
      if (!cspReportAcceptedContentType(c.req.header("content-type"))) {
        throw new HttpError(415, "csp-report-content-type", "只接受 CSP report-uri 或 report-to JSON");
      }
      const payload = await c.req.json().catch((error) => {
        // bodyLimit 在 chunked/stream 请求上以 BodyLimitError 失败；不能把体积超限误报成格式错误。
        if (error instanceof Error && error.name === "BodyLimitError") {
          throw new HttpError(413, "csp-report-too-large", "CSP 报告请求体过大");
        }
        return null;
      });
      const reports = normalizeCspReports(payload);
      if (reports.length === 0) {
        throw new HttpError(400, "csp-report-invalid", "CSP 报告格式无效");
      }
      const allowed = allowedHosts(c, input.allowedHosts);
      const reportOrigin = c.req.header("origin");
      const parsedOrigin = parseOriginHeader(reportOrigin);
      const reportOriginHost = parsedOrigin?.host ?? null;
      const exactOrigin = reportOrigin === undefined ? null : allowedExactOrigin(reportOrigin, allowed);
      if (reportOrigin !== undefined && (!parsedOrigin || !exactOrigin)) {
        throw new HttpError(403, "csp-report-source-denied", "只接受本站 CSP 报告");
      }
      for (const report of reports) {
        if (!allowed.has(report.sourceHost) || (reportOriginHost !== null && reportOriginHost !== report.sourceHost)) {
          throw new HttpError(403, "csp-report-source-denied", "只接受本站 CSP 报告");
        }
        if (await store.increment(report) === "at-cap") {
          throw new HttpError(429, "csp-report-aggregate-full", "CSP 报告聚合容量已满");
        }
      }
      if (exactOrigin) {
        c.header("access-control-allow-origin", exactOrigin);
        c.header("vary", "Origin");
      }
      return c.body(null, 204);
    });
}

/** 运营只读汇总：聚合行本身不含用户标识；沿用运营只读能力 quota.read。 */
export function createCspReportOpsRoutes(input: Readonly<{
  store?: CspReportAggregateStore;
  requireOperator?: () => MiddlewareHandler<AppBindings>;
}> = {}) {
  const store = input.store ?? new SurrealCspReportAggregateStore();
  const requireOperator = input.requireOperator ?? (() => requirePlatformOperator("quota.read"));
  return new Hono<AppBindings>().get("/api/ops/csp-report-summary", requireOperator(), async (c) => {
    const url = new URL(c.req.url);
    const seen = new Set<string>();
    for (const key of url.searchParams.keys()) {
      if (key !== "limit" || seen.has(key)) {
        throw new HttpError(422, "csp-report-summary-invalid-query", "只接受单个 limit 参数");
      }
      seen.add(key);
    }
    const raw = url.searchParams.get("limit");
    const limit = raw === null ? SUMMARY_DEFAULT_LIMIT : Number.parseInt(raw, 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > SUMMARY_MAX_LIMIT) {
      throw new HttpError(422, "csp-report-summary-invalid-limit", "limit 须为 1–500 的整数");
    }
    const rows = await store.list(limit);
    return c.json({
      generatedAt: new Date().toISOString(),
      retentionDays: CSP_REPORT_RETENTION_DAYS,
      maxRows: CSP_REPORT_MAX_ROWS,
      totalCount: rows.reduce((total, row) => total + row.count, 0),
      rows,
    });
  });
}
