import type { Surreal } from "surrealdb";
import { toRecordIdString, UNRESOLVED_REFERENCE_LABEL } from "../tools/reference-display";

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
 * - 上一轮答复文本：供模型衔接上下文，并按答复中的条目顺序消解指代。
 *
 * 会话键由调用者会话的 database 名和用户记录 ID 组成。缺少任一项时跳过记忆。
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

export type RecordAnchorField = { key: string; label: string; fieldType?: string };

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
  fields?: RecordAnchorField[];
  /** 最近一批检索中的位置和原始条数，旧锚点没有位置。 */
  listPosition?: { index: number; size: number };
  /** 记录时间戳（毫秒）。 */
  updatedAt: number;
};

export type AiSessionMemory = {
  anchors: RecordAnchor[];
  /** 上一轮助手答复文本。 */
  lastAnswer?: string;
  updatedAt: number;
};

const sessions = new Map<string, AiSessionMemory>();

/**
 * 取调用者当前 database 内的会话键。
 * 查不到或抛错都返回 undefined——记忆是增强项，不能因此中断主流程。
 */
export async function resolveSessionKey(session: Surreal): Promise<string | undefined> {
  try {
    const [value] = await session.query("RETURN [session::db(), fn::current_user()]");
    if (!Array.isArray(value)) return undefined;
    // 兼容旧测试桩返回的单个用户 ID。
    if (value.length === 1 && typeof value[0] === "string") return value[0] || undefined;
    const [db, user] = value;
    if (typeof db !== "string" || !db) return undefined;
    const userId = typeof user === "string" ? user : toRecordIdString(user);
    return userId ? `${db}::${userId}` : undefined;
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
type NewAnchor = Omit<RecordAnchor, "updatedAt" | "listPosition">;

export function rememberAnchor(key: string | undefined, anchor: NewAnchor): void {
  updateAnchors(key, [anchor], false);
}

/** 将本次检索的结果按原顺序置顶，历史锚点去重后留在后面。 */
export function rememberAnchors(key: string | undefined, anchors: readonly NewAnchor[]): void {
  updateAnchors(key, anchors, true);
}

function updateAnchors(key: string | undefined, anchors: readonly NewAnchor[], ordered: boolean): void {
  if (!key || anchors.length === 0) return;
  const idOf = (anchor: NewAnchor) => JSON.stringify([anchor.sheetId, anchor.recordId]);
  const unique = new Map<string, NewAnchor>();
  for (const anchor of anchors) {
    const id = idOf(anchor);
    if (!unique.has(id)) unique.set(id, anchor);
  }
  const now = Date.now();
  const memory = ensureSession(key, now);
  const nextBatch = [...unique.values()].map((anchor, index): RecordAnchor => ({
    ...anchor,
    updatedAt: now,
    ...(ordered ? { listPosition: { index, size: unique.size } } : {}),
  }));
  const existingDeduped = memory.anchors
    .filter((anchor) => !unique.has(idOf(anchor)))
    .map(({ listPosition: _listPosition, ...anchor }) => anchor);
  memory.anchors = [
    ...nextBatch,
    ...existingDeduped,
  ].slice(0, MAX_SESSION_ANCHORS);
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

const CHINESE_ORDINALS = [
  "一", "二", "三", "四", "五", "六", "七", "八", "九", "十",
  "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
];
const ORDINAL = /第\s*([0-9]+|[零一二三四五六七八九十]+)\s*[条行]|首\s*[条行]|最后\s*(?:[一1]\s*)?[条行]/g;
const NUMERIC_KEY = /^-?\d+(?:\.\d+)?$/;

function normalizeAmounts(text: string): string {
  return text.replace(/(?<=\d)[,，](?=\d{3}(?!\d))/g, "");
}

/** 按唯一标签或业务值在文本中首次出现的位置排序。 */
function mentionedAnchors(anchors: readonly RecordAnchor[], text: string, includeAmounts: boolean): RecordAnchor[] {
  const comparable = normalizeAmounts(text);
  const identities = anchors.map(({ label }) => {
    const full = normalizeAmounts(label);
    const [first, ...details] = full.split(" || ");
    const name = first && !NUMERIC_KEY.test(first) ? first : undefined;
    const keys = new Set([full, ...(name ? [name] : []), ...details.filter((value) => NUMERIC_KEY.test(value))]);
    return { name, keys: [...keys].filter((value) =>
      value.length >= 2 && value !== UNRESOLVED_REFERENCE_LABEL && (includeAmounts || !NUMERIC_KEY.test(value))) };
  });
  const namesInAnswer = identities.some(({ name }) => name && comparable.includes(name));
  const numbers = includeAmounts ? [...comparable.matchAll(/[^。；;\n]+/g)].flatMap((segment) =>
    [...segment[0].matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => ({
      value: match[0], position: segment.index + match.index, segment: segment[0],
    }))) : [];
  const occurrences = new Map<string, number>();
  for (const { keys } of identities) {
    for (const key of keys) occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
  }
  return anchors.flatMap((anchor, index) => {
    const { name, keys } = identities[index]!;
    const positions = keys.filter((key) => occurrences.get(key) === 1).map((key) => {
      if (!NUMERIC_KEY.test(key)) return comparable.indexOf(key);
      // 答复包含债权人名称时，金额需与该行名称同段出现，避免把前面的分组小计误认成条目。
      return numbers.find((number) => number.value === key && (!namesInAnswer || (name && number.segment.includes(name))))?.position ?? -1;
    }).filter((position) => position >= 0);
    return positions.length > 0 ? [{ anchor, position: Math.min(...positions) }] : [];
  }).sort((a, b) => a.position - b.position).map(({ anchor }) => anchor);
}

/** 优先按追问中的序数或名称定位，保留无指名时的旧规则。 */
export function selectReferralAnchor(
  anchors: readonly RecordAnchor[],
  previousAnswer: string | undefined,
  taskText?: string,
): AnchorReferral {
  if (anchors.length === 0) return { candidates: [], ambiguous: false };
  const unique = (anchor: RecordAnchor): AnchorReferral => ({ anchor, candidates: [anchor], ambiguous: false });
  const targetText = taskText?.split(/(?:拟)?写入内容为\s*[：:]/, 1)[0] ?? "";
  const ordinals = new Set([...targetText.matchAll(ORDINAL)].map(([phrase, number]) => {
    if (phrase.startsWith("最后")) return "last" as const;
    if (!number) return 0;
    return /^\d+$/.test(number) ? Number(number) - 1 : CHINESE_ORDINALS.indexOf(number);
  }));
  if (ordinals.size > 0) {
    const [index] = ordinals;
    if (ordinals.size === 1 && (index === "last" || (index !== undefined && index >= 0))) {
      const mentioned = previousAnswer ? mentionedAnchors(anchors, previousAnswer, true) : [];
      const inAnswer = mentioned.at(index === "last" ? -1 : index);
      if (inAnswer) return unique(inAnswer);
      const inBatch = anchors.find(({ listPosition }) => listPosition
        && listPosition.index === (index === "last" ? listPosition.size - 1 : index));
      if (inBatch) return unique(inBatch);
    }
    return { candidates: [...anchors], ambiguous: true };
  }
  if (targetText) {
    const [named, other] = mentionedAnchors(anchors, targetText, false);
    if (named && !other) return unique(named);
  }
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
