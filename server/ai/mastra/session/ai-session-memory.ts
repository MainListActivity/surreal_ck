import type { Surreal } from "surrealdb";

/**
 * AI 会话记忆（JJI-012）。
 *
 * 生产事故形态：同一会话里用户说「把上一轮指出的那一条的金额改成 X」，
 * AI 回答「没有上一轮记录锚点」，把上一轮答复重讲一遍，且不产出确认卡。
 *
 * 根因：服务端每次 `/api/chat` 都是独立 run，跨消息没有任何锚点可继承；
 * 而模型看不到上一轮定位过哪条记录，只能自己猜或干脆否认。
 *
 * 本模块提供**进程内**的会话记忆：
 * - 锚点（workbook/sheet/record + 该行关键值）：由工具在定位到记录时写入；
 * - 上一轮答复文本：用于识别「模型把上轮答复重讲一遍」并换成缺项说明。
 *
 * 会话身份用调用者会话里的 `fn::current_user()`——它是**按 database 隔离**的用户 id，
 * 天然满足「当前权限范围内」与「不跨用户串台」。取不到时降级为不记忆（fail-soft）。
 *
 * 已知边界：记忆只在本进程内有效（服务重启或多实例时不共享）。这是刻意的取舍——
 * 锚点属于对话上下文而非业务数据，不落库、不跨 workspace、不参与审计。
 */

/** 会话记忆有效期（毫秒）：超过即视为新会话。 */
export const SESSION_MEMORY_TTL_MS = 30 * 60 * 1000;
/** 单会话保留的锚点数量上限。 */
export const MAX_SESSION_ANCHORS = 8;
/** 进程内会话条目上限（超出按最久未更新淘汰）。 */
export const MAX_SESSION_ENTRIES = 500;
/** 上一轮答复文本保留长度上限（超出截断，避免占内存）。 */
const MAX_ANSWER_CHARS = 4000;

export type RecordAnchor = {
  /** 锚点所属工作簿（跨工作簿不串台）。 */
  workbookId?: string;
  /** 锚点所属数据表。 */
  sheetId: string;
  /** 锚点记录 id。 */
  recordId: string;
  /** 可读标签（如「华辰建设有限公司 || 2800000」）。 */
  label: string;
  /** 锚点记录的关键字段值（供模型写回提案时给出当前值）。 */
  values?: Record<string, unknown>;
  /** 锚点数据表的字段清单（供模型挑出要改的字段、供缺项说明列出可选字段）。 */
  fields?: Array<{ key: string; label: string }>;
  /** 记录时间戳（毫秒）。 */
  updatedAt: number;
};

export type AiSessionMemory = {
  anchors: RecordAnchor[];
  /** 上一轮助手答复文本（用于识别重复输出）。 */
  lastAnswer?: string;
  updatedAt: number;
};

const sessions = new Map<string, AiSessionMemory>();
/** session 对象 → 会话键缓存（一次 run 内不重复查 current_user）。 */
const sessionKeyCache = new WeakMap<object, string>();

function firstStatementValue(queryResult: unknown): unknown {
  if (!Array.isArray(queryResult)) return undefined;
  const first = queryResult[0];
  if (!Array.isArray(first)) return undefined;
  return first[0];
}

/**
 * 取调用者的会话键（按 database 隔离的用户 id）。
 * 查不到或抛错都返回 undefined——记忆是增强项，不能因此中断主流程。
 */
export async function resolveSessionKey(session: Surreal): Promise<string | undefined> {
  const cached = sessionKeyCache.get(session as unknown as object);
  if (cached) return cached;
  try {
    const result = await session.query("RETURN fn::current_user()");
    const value = firstStatementValue(result);
    const key = typeof value === "string" ? value : value == null ? undefined : String(value);
    if (!key) return undefined;
    sessionKeyCache.set(session as unknown as object, key);
    return key;
  } catch {
    return undefined;
  }
}

function prune(now: number): void {
  for (const [key, memory] of sessions) {
    if (now - memory.updatedAt > SESSION_MEMORY_TTL_MS) sessions.delete(key);
  }
  while (sessions.size > MAX_SESSION_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [key, memory] of sessions) {
      if (memory.updatedAt < oldestAt) {
        oldestAt = memory.updatedAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
}

function ensureSession(key: string, now: number): AiSessionMemory {
  const existing = sessions.get(key);
  if (existing) {
    existing.updatedAt = now;
    return existing;
  }
  const created: AiSessionMemory = { anchors: [], updatedAt: now };
  sessions.set(key, created);
  return created;
}

/** 读会话记忆（过期条目按不存在处理）。 */
export function readSessionMemory(key: string | undefined): AiSessionMemory | undefined {
  if (!key) return undefined;
  const memory = sessions.get(key);
  if (!memory) return undefined;
  const now = Date.now();
  if (now - memory.updatedAt > SESSION_MEMORY_TTL_MS) {
    sessions.delete(key);
    return undefined;
  }
  prune(now);
  return memory;
}

/**
 * 写入锚点。同一 (sheetId, recordId) 视为同一条，覆盖更新并置顶。
 * 没有会话键时静默跳过（不抛错）。
 */
export function rememberAnchor(key: string | undefined, anchor: Omit<RecordAnchor, "updatedAt">): void {
  if (!key) return;
  const now = Date.now();
  const memory = ensureSession(key, now);
  const next: RecordAnchor = { ...anchor, updatedAt: now };
  memory.anchors = [
    next,
    ...memory.anchors.filter((item) => !(item.sheetId === anchor.sheetId && item.recordId === anchor.recordId)),
  ].slice(0, MAX_SESSION_ANCHORS);
  memory.updatedAt = now;
  prune(now);
}

/** 记住上一轮答复（供重复输出识别）。 */
export function rememberAnswer(key: string | undefined, text: string | undefined): void {
  if (!key || !text || !text.trim()) return;
  const now = Date.now();
  const memory = ensureSession(key, now);
  memory.lastAnswer = text.slice(0, MAX_ANSWER_CHARS);
  memory.updatedAt = now;
  prune(now);
}

/**
 * 取当前上下文可用的锚点：优先同工作簿，其次同数据表，最后不限。
 * 这样「上一轮那一条」在工作簿切换后不会误指到别的表的记录。
 */
export function selectAnchors(
  memory: AiSessionMemory | undefined,
  scope: { workbookId?: string; sheetId?: string },
): RecordAnchor[] {
  if (!memory || memory.anchors.length === 0) return [];
  const byWorkbook = scope.workbookId
    ? memory.anchors.filter((anchor) => anchor.workbookId === scope.workbookId)
    : [];
  if (byWorkbook.length > 0) return byWorkbook;
  const bySheet = scope.sheetId
    ? memory.anchors.filter((anchor) => anchor.sheetId === scope.sheetId)
    : [];
  if (bySheet.length > 0) return bySheet;
  return memory.anchors;
}

/** 归一化文本用于「是否只是把上轮答复重讲一遍」的比较。 */
export function normalizeAnswerText(text: string): string {
  return text.replace(/\s+/g, "").replace(/[，。！？、；：""''（）()[\]【】,.!?;:]/g, "");
}

/** 指代消解结果：唯一命中的锚点，或无法唯一定位时的候选集。 */
export type AnchorReferral = {
  /** 唯一命中的锚点（没有则为 undefined）。 */
  anchor?: RecordAnchor;
  /** 候选锚点（多于一条即无法唯一定位）。 */
  candidates: RecordAnchor[];
  /** 是否无法唯一定位。 */
  ambiguous: boolean;
};

/**
 * 消解「上一轮指出的那一条」：
 * - 上轮答复里出现过锚点标签 → 以被点名的那条为准（唯一命中才算命中）；
 * - 上轮答复不可用但只有一条锚点 → 就是它；
 * - 其余情况 → 无法唯一定位（交由上层说明缺什么）。
 */
export function selectReferralAnchor(
  anchors: readonly RecordAnchor[],
  previousAnswer: string | undefined,
): AnchorReferral {
  if (anchors.length === 0) return { candidates: [], ambiguous: false };
  if (previousAnswer) {
    const mentioned = anchors.filter((anchor) => Boolean(anchor.label) && previousAnswer.includes(anchor.label));
    if (mentioned.length === 1) return { anchor: mentioned[0], candidates: mentioned, ambiguous: false };
    if (mentioned.length > 1) return { candidates: mentioned, ambiguous: true };
  }
  if (anchors.length === 1) return { anchor: anchors[0], candidates: [...anchors], ambiguous: false };
  return { candidates: [...anchors], ambiguous: true };
}

/**
 * 判断本轮文本是否只是把上一轮答复重讲一遍。
 * 判据：归一化后完全相同，或两者互为子串且长度接近（模型复述后补一句尾话的常见形态）。
 */
export function repeatsPreviousAnswer(text: string, previous: string | undefined): boolean {
  if (!previous) return false;
  const current = normalizeAnswerText(text);
  const prior = normalizeAnswerText(previous);
  if (!current || !prior) return false;
  if (current === prior) return true;
  if (current.length < 20 || prior.length < 20) return false;
  if (prior.includes(current) && current.length >= prior.length * 0.6) return true;
  return current.includes(prior) && prior.length >= current.length * 0.6;
}
