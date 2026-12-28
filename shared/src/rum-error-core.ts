// 浏览器错误上报零依赖核心：脱敏与帧规范化纯函数 + 版本/类型常量。
// 与 rum-constants 同级约束——绝不 import zod 或任何依赖，
// 因为客户端（rum-error-client）会静态引入本模块并进入浏览器 bundle。
export const RUM_ERROR_VERSION = 1 as const;

export const RUM_ERROR_KINDS = ["error", "unhandledrejection", "resource", "chunkload"] as const;
export type RumErrorKind = (typeof RUM_ERROR_KINDS)[number];

export const WORKSPACE_ENTRY_FAILURE_CATEGORIES = [
  "selection", "selection-unconfirmed", "transport", "authentication",
  "connection-unavailable", "entry-aborted", "timeout", "initialization",
] as const;
export type WorkspaceEntryFailureCategory = (typeof WORKSPACE_ENTRY_FAILURE_CATEGORIES)[number];

export function createWorkspaceEntryFailureChannel() {
  let report: ((category: WorkspaceEntryFailureCategory) => void) | undefined;
  const pending: WorkspaceEntryFailureCategory[] = [];
  return {
    publish(category: WorkspaceEntryFailureCategory) {
      // Runtime defense too: never forward arbitrary upstream messages.
      if (!WORKSPACE_ENTRY_FAILURE_CATEGORIES.includes(category)) return;
      if (report) report(category);
      else if (pending.length < 8) pending.push(category);
    },
    install(reporter: (category: WorkspaceEntryFailureCategory) => void) {
      report = reporter;
      for (const category of pending.splice(0)) reporter(category);
    },
  };
}
export const workspaceEntryFailures = createWorkspaceEntryFailureChannel();

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// JWT：三段 base64url（头部以 eyJ 开头为典型特征，放宽到任意三段长 token）
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g;
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const HEX_RE = /\b[0-9a-fA-F]{16,}\b/g;
const LONGNUM_RE = /\b\d{6,}\b/g;
const QUERY_RE = /(\?[A-Za-z0-9_&=.%+-]*)|(\?[^\s"')]*)/g;
const WS_RE = /\s+/g;

/**
 * 客户端脱敏：去掉 URL 查询串、邮箱、JWT、长十六进制/UUID、长数字 ID。
 * 输出只做聚合统计，绝不还原——脱敏是单向的。
 */
export function scrubErrorText(input: string, maxLen = 300): string {
  let out = input.slice(0, 2000);
  out = out.replace(JWT_RE, "[token]");
  out = out.replace(EMAIL_RE, "[email]");
  out = out.replace(UUID_RE, "[id]");
  out = out.replace(HEX_RE, "[hex]");
  out = out.replace(QUERY_RE, "?");
  out = out.replace(LONGNUM_RE, "[n]");
  out = out.replace(WS_RE, " ").trim();
  return out.slice(0, maxLen);
}

/** 顶部帧规范化：只保留 文件名:行:列，丢弃 origin、查询串与括注。 */
export function scrubFrame(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  if (/^(?:chrome|moz|safari)-extension:/.test(raw.trim()) || raw.includes("-extension://")) return undefined;
  const match = raw.match(/([A-Za-z0-9_./-]+\.(?:js|mjs|ts|svelte))(?:\?[^\s:)]*)?:(\d+):(\d+)/);
  if (!match) return undefined;
  // 只保留路径末两段，避免泄露目录结构细节之外的噪声（且规范化利于聚合）
  const file = match[1].split("/").slice(-2).join("/");
  return `${file}:${match[2]}:${match[3]}`.slice(0, 200);
}

/** 从 raw stack 提取首个应用帧（跳过浏览器内置帧）。 */
export function topFrame(stack: string | undefined | null): string | undefined {
  if (!stack) return undefined;
  for (const line of stack.split("\n").slice(0, 8)) {
    const frame = scrubFrame(line);
    if (frame) return frame;
  }
  return undefined;
}
