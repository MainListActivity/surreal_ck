const MAX_REPORTS_PER_REQUEST = 10;
const MAX_URI_INPUT_LENGTH = 2048;
const BLOCKED_TOKENS = new Set([
  "inline",
  "eval",
  "wasm-eval",
  "trusted-types-policy",
  "trusted-types-sink",
  "self",
  "data",
  "blob",
  "filesystem",
  "mediastream",
  "about",
]);

export type NormalizedCspReport = Readonly<{
  /** 文档 URL 的 host（可含非默认端口）；路径、查询串与片段一律丢弃。 */
  sourceHost: string;
  /** 单个 CSP directive 名称，例如 script-src-elem。 */
  directive: string;
  /** inline/eval/self 等固定类别，或 http(s) blocked URL 的 origin；其他 scheme 只保留 scheme。 */
  blockedUri: string;
}>;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** CSP 文档/来源 URL 只保留 host；凭据、路径、查询串、片段与非 http(s) 一律拒绝。 */
export function hostFromDocumentUri(value: unknown): string | null {
  const input = stringValue(value);
  if (!input || input.length > MAX_URI_INPUT_LENGTH) return null;
  try {
    const url = new URL(input);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url.host.toLowerCase().replace(/\.$/u, "");
  } catch {
    return null;
  }
}

export function parseOriginHeader(value: string | undefined): Readonly<{ origin: string; host: string; protocol: "http:" | "https:" }> | null {
  if (!value || value === "null" || value.length > 512) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return {
      origin: url.origin,
      host: url.host.toLowerCase().replace(/\.$/u, ""),
      protocol: url.protocol,
    };
  } catch {
    return null;
  }
}

export function hostFromOriginHeader(value: string | undefined): string | null {
  return parseOriginHeader(value)?.host ?? null;
}

function directiveToken(value: unknown): string | null {
  const input = stringValue(value)?.toLowerCase();
  if (!input) return null;
  const token = input.split(/\s+/u, 1)[0] ?? "";
  return /^[a-z][a-z0-9-]{1,63}$/u.test(token) ? token : null;
}

/** 只保留做 CSP 收紧决策所需的类别或 origin，避免借报告通道写入用户标识/查询串。 */
export function sanitizeBlockedUri(value: unknown): string | null {
  const input = stringValue(value);
  if (!input) return "empty";
  if (input.length > MAX_URI_INPUT_LENGTH) return "overlong";
  const lower = input.toLowerCase();
  if (BLOCKED_TOKENS.has(lower)) return lower;
  try {
    const url = new URL(input);
    if (url.protocol === "https:" || url.protocol === "http:") {
      const origin = url.origin.toLowerCase();
      return origin.length <= 256 ? origin : "overlong";
    }
    const scheme = url.protocol.slice(0, -1).toLowerCase();
    return /^[a-z][a-z0-9+.-]{0,31}$/u.test(scheme) ? scheme : "other";
  } catch {
    return "other";
  }
}

function normalizeOne(entry: unknown): NormalizedCspReport | null {
  const outer = record(entry);
  if (!outer) return null;
  if (outer.type !== undefined && outer.type !== "csp-violation") return null;
  const body = record(outer.body) ?? outer;
  const documentHost = hostFromDocumentUri(
    body.documentURL ?? body["document-uri"] ?? outer.url,
  );
  const outerHost = hostFromDocumentUri(outer.url);
  if (outerHost !== null && outerHost !== documentHost) return null;
  const directive = directiveToken(
    body.effectiveDirective ?? body.violatedDirective ?? body["effective-directive"] ?? body["violated-directive"],
  );
  const blockedUri = sanitizeBlockedUri(body.blockedURL ?? body["blocked-uri"]);
  if (!documentHost || !directive || !blockedUri) return null;
  return { sourceHost: documentHost, directive, blockedUri };
}

/** 同时解析 report-uri 的 csp-report 对象与 report-to 的 application/reports+json 批式数组。 */
export function normalizeCspReports(payload: unknown): NormalizedCspReport[] {
  const root = record(payload);
  const legacy = root ? record(root["csp-report"]) : null;
  const entries = legacy
    ? [legacy]
    : Array.isArray(payload)
      ? payload.slice(0, MAX_REPORTS_PER_REQUEST)
      : root
        ? [payload]
        : [];
  return entries.flatMap((entry) => {
    const normalized = normalizeOne(entry);
    return normalized ? [normalized] : [];
  });
}

export function cspReportAcceptedContentType(contentType: string | undefined): boolean {
  const type = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return type === "application/csp-report" || type === "application/reports+json";
}
