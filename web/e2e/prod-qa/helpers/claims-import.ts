// claims-vertical-573 写入用例辅助逻辑：受保护巡检工作区识别、URL 解析与精确工作簿 ID 归属判定。
export const PROTECTED_MONITOR_WORKSPACES: ReadonlySet<string> = new Set([
  "qa-synth-monitor",
]);

const WORKBOOK_ID_RE = /^workbook:[A-Za-z0-9_]+$/;
const QUOTED_SIMPLE_RECORD_ID_RE = /^([A-Za-z0-9_]+):(?:⟨([A-Za-z0-9_]+)⟩|`([A-Za-z0-9_]+)`)$/u;
const ENTITY_TABLE_RE = /^ent_[A-Za-z0-9_]+$/;

export function isProtectedMonitorWorkspace(slug: string | null | undefined): boolean {
  if (!slug) return false;
  return PROTECTED_MONITOR_WORKSPACES.has(slug.trim().toLowerCase());
}

export function extractWorkspaceSlugFromUrl(rawUrl: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    return null;
  }
  const match = pathname.match(/^\/w\/([^/?#]+)(?:\/|$)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function extractWorkbookIdFromUrl(rawUrl: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    return null;
  }
  const match = pathname.match(/^\/w\/[^/?#]+\/wb\/([^/?#]+)(?:\/|$)/);
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const normalized = formatRecordId(decoded);
  return WORKBOOK_ID_RE.test(normalized) ? normalized : null;
}

export function isSafeWorkbookId(value: string): boolean {
  return WORKBOOK_ID_RE.test(value);
}

export function isSafeEntityTableName(value: string): boolean {
  return ENTITY_TABLE_RE.test(value);
}

export function formatRecordId(value: unknown): string {
  let raw = "";
  if (typeof value === "string") raw = value;
  else if (value && typeof value === "object" && "toString" in value && typeof value.toString === "function") {
    raw = value.toString();
  }
  const match = QUOTED_SIMPLE_RECORD_ID_RE.exec(raw);
  if (!match) return raw;
  return `${match[1]}:${match[2] ?? match[3]}`;
}

/**
 * 仅在能唯一确认是「本次测试新创建的工作簿 ID」时返回它；
 * 绝不按名称模糊匹配，也绝在多条候选时随意删除。
 */
export function resolveExactCreatedWorkbookId(params: {
  capturedWorkbookId: string | null;
  existingWorkbookIds: ReadonlySet<string>;
  exactNameCandidateIds: readonly string[];
}): string | null {
  const { capturedWorkbookId, existingWorkbookIds, exactNameCandidateIds } = params;
  if (capturedWorkbookId) {
    if (!isSafeWorkbookId(capturedWorkbookId)) {
      throw new Error(`非法工作簿 ID 格式：${capturedWorkbookId}`);
    }
    if (existingWorkbookIds.has(capturedWorkbookId)) {
      throw new Error(`捕获的工作簿 ID ${capturedWorkbookId} 在上传前已存在，拒绝删除旧工作簿`);
    }
    return capturedWorkbookId;
  }
  const newlyCreated = [...new Set(exactNameCandidateIds)].filter(
    (id) => isSafeWorkbookId(id) && !existingWorkbookIds.has(id),
  );
  if (newlyCreated.length === 0) return null;
  if (newlyCreated.length > 1) {
    throw new Error(`精确名称命中多个新工作簿，拒绝模糊删除（数量=${newlyCreated.length}）`);
  }
  return newlyCreated[0]!;
}
