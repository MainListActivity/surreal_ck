import { StringRecordId, type Surreal } from "surrealdb";
import type { AiContextSnapshot } from "@surreal-ck/shared";

/**
 * 引用列的可读化（JJI-010）。
 *
 * 破产债权台账里「债权人」是引用列，行里存的是内部记录 id（如 `ent_creditors:xxx`）。
 * 这些 id 直接进 AI 上下文或 AI 文本时，用户看到的是裸数据库 id——不可辨识、也不该外露。
 *
 * 本模块只做两件事：
 * 1. 用**调用者会话**把引用 id 解析成可辨识名称（债权人姓名/单位名称）；
 * 2. 确实解析不出来时给出清晰中文占位，绝不把裸 id 留给模型或用户。
 *
 * 权限边界：解析走调用者自己的 SurrealDB 会话，目标表的 SELECT 权限由表 PERMISSIONS 兜底，
 * 越权记录查不到 → 走占位，不会泄露。
 */

/** 无法解析时的中文占位（模型与用户可见文案统一用它）。 */
export const UNRESOLVED_REFERENCE_LABEL = "未解析的关联记录";

/** 展示名回退链：显式 displayKey → name → display_name → email。 */
const DISPLAY_KEY_FALLBACK = ["name", "display_name", "email"] as const;

/** 引用列的展示规格：字段 key → 目标表与展示字段。 */
export type ReferenceSpec = {
  table: string;
  displayKey?: string;
};

/** 记录 id 形态：`table:key`。裸 id 出现在文本里就替换成可读名称或中文占位。 */
const RECORD_ID_PATTERN = /[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_][A-Za-z0-9_-]*/g;

/**
 * 业务实体表前缀：只有这些表的记录 id 需要从文本里清掉。
 * sheet/workbook 这类结构 id 不在用户可辨识的「记录」范畴内，保留原样避免噪声。
 */
const SCRUBBABLE_TABLE_PREFIXES = ["ent_", "app_user"];

function firstStatementRows<T>(queryResult: unknown): T[] {
  if (!Array.isArray(queryResult)) return [];
  const first = queryResult[0];
  return Array.isArray(first) ? (first as T[]) : [];
}

function isSafeIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

/**
 * 从列定义里提取引用列规格。
 * 同时接受两种形状：sheet.column_defs 的 stored 蛇形键（field_type/reference_table/…）
 * 与前端传入的 GridColumnDef 驼峰键（fieldType/referenceTable/…）。
 * 非引用列、缺目标表的列一律跳过——目标表缺失时只能走占位。
 */
export function collectReferenceSpecs(columnDefs: readonly unknown[]): Map<string, ReferenceSpec> {
  const specs = new Map<string, ReferenceSpec>();
  for (const raw of columnDefs) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const def = raw as {
      key?: unknown;
      field_type?: unknown;
      fieldType?: unknown;
      reference_table?: unknown;
      referenceTable?: unknown;
      reference_display_key?: unknown;
      referenceDisplayKey?: unknown;
    };
    if (typeof def.key !== "string" || !def.key) continue;
    const fieldType = typeof def.field_type === "string" ? def.field_type : def.fieldType;
    if (fieldType !== "reference") continue;
    const table = typeof def.reference_table === "string" ? def.reference_table : def.referenceTable;
    if (typeof table !== "string" || !isSafeIdentifier(table)) continue;
    const rawDisplayKey = typeof def.reference_display_key === "string"
      ? def.reference_display_key
      : def.referenceDisplayKey;
    const displayKey = typeof rawDisplayKey === "string" && isSafeIdentifier(rawDisplayKey)
      ? rawDisplayKey
      : undefined;
    specs.set(def.key, { table, ...(displayKey ? { displayKey } : {}) });
  }
  return specs;
}

/** 从一行值里取出所有引用 id（单值与数组都处理）。 */
export function collectReferenceIds(
  values: Record<string, unknown>,
  specs: ReadonlyMap<string, ReferenceSpec>,
): string[] {
  return collectReferenceIdsByKeys(values, specs.keys());
}

/**
 * 按引用字段的 key 集合提取引用 id。
 * 不依赖目标表是否声明——只要字段是引用类型就把 id 收出来（用于关联记录预读）。
 */
export function collectReferenceIdsByKeys(
  values: Record<string, unknown>,
  keys: Iterable<string>,
): string[] {
  const ids: string[] = [];
  for (const key of keys) {
    const value = values[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.includes(":")) ids.push(item);
      }
      continue;
    }
    if (typeof value === "string" && value.includes(":")) ids.push(value);
  }
  return Array.from(new Set(ids));
}

function projectionFor(displayKey: string | undefined): string {
  const cols = displayKey ? [displayKey, ...DISPLAY_KEY_FALLBACK] : [...DISPLAY_KEY_FALLBACK];
  return Array.from(new Set(["id", ...cols])).join(", ");
}

function pickLabel(record: Record<string, unknown>, displayKey: string | undefined): string | null {
  const cols = displayKey ? [displayKey, ...DISPLAY_KEY_FALLBACK] : [...DISPLAY_KEY_FALLBACK];
  for (const col of cols) {
    const value = record[col];
    if (value != null && String(value) !== "") return String(value);
  }
  return null;
}

/**
 * 解析引用 id → 可读标签。查不到 / 无权限的 id 不进结果表（调用方走占位）。
 * 同一目标表的 id 合并成一条参数化查询。
 */
export async function resolveReferenceLabels(
  session: Surreal,
  ids: readonly string[],
  specs: ReadonlyMap<string, ReferenceSpec>,
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const byTable = new Map<string, Set<string>>();
  for (const id of ids) {
    for (const spec of specs.values()) {
      // 只有与 id 的表前缀一致才归到该目标表，避免把 id 丢给错误的表查询。
      const prefix = `${spec.table}:`;
      if (!id.startsWith(prefix)) continue;
      const set = byTable.get(spec.table);
      if (set) set.add(id);
      else byTable.set(spec.table, new Set([id]));
    }
  }
  for (const [table, tableIds] of byTable) {
    // 展示字段可能因列而异；同一目标表取第一个声明的 displayKey 即可（模板里同表展示字段一致）。
    let displayKey: string | undefined;
    for (const spec of specs.values()) {
      if (spec.table === table && spec.displayKey) {
        displayKey = spec.displayKey;
        break;
      }
    }
    try {
      const result = await session.query(
        `SELECT ${projectionFor(displayKey)} FROM type::table($tb) WHERE id INSIDE $ids`,
        { tb: table, ids: [...tableIds].map((id) => new StringRecordId(id)) },
      );
      for (const record of firstStatementRows<Record<string, unknown>>(result)) {
        const id = String(record.id);
        const label = pickLabel(record, displayKey);
        if (label) labels.set(id, label);
      }
    } catch {
      // 目标表不可读（权限/不存在）→ 全部走占位，不抛错中断主流程。
    }
  }
  return labels;
}

/** 单个引用值的展示文案：命中解析结果用名称，否则用中文占位（绝不回退裸 id）。 */
export function referenceLabel(id: string, labels: ReadonlyMap<string, string>): string {
  return labels.get(id) ?? UNRESOLVED_REFERENCE_LABEL;
}

/**
 * 把一行值里的引用 id 换成可读名称（就地返回新对象，不改原对象）。
 * 非引用字段原样保留。
 */
export function withReferenceLabels(
  values: Record<string, unknown>,
  specs: ReadonlyMap<string, ReferenceSpec>,
  labels: ReadonlyMap<string, string>,
): Record<string, unknown> {
  if (specs.size === 0) return values;
  const out: Record<string, unknown> = { ...values };
  for (const key of specs.keys()) {
    if (!(key in out)) continue;
    const value = out[key];
    if (Array.isArray(value)) {
      out[key] = value.map((item) => (typeof item === "string" ? referenceLabel(item, labels) : item));
      continue;
    }
    if (typeof value === "string") out[key] = referenceLabel(value, labels);
  }
  return out;
}

/**
 * AI 上下文快照里的引用可读化（JJI-010）。
 *
 * 快照的 selectedRow.visibleValues 里，引用列存的是内部记录 id。
 * 直接进模型提示词，模型就会把裸 id 写进答复——这里在进模型之前换成可辨识名称。
 * 解析走调用者会话（权限范围内），解析不出来的用中文占位。
 */
export async function resolveContextReferences(
  session: Surreal,
  context: AiContextSnapshot,
): Promise<{ context: AiContextSnapshot; labels: Map<string, string> }> {
  const selectedRow = context.selectedRow;
  const sheetId = context.sheet?.id;
  if (!selectedRow || !sheetId) return { context, labels: new Map<string, string>() };
  try {
    const sheetResult = await session.query(
      `SELECT column_defs FROM $sheet LIMIT 1`,
      { sheet: new StringRecordId(sheetId) },
    );
    const rows = firstStatementRows<{ column_defs?: unknown }>(sheetResult);
    const columnDefs = Array.isArray(rows[0]?.column_defs) ? rows[0]!.column_defs : [];
    const specs = collectReferenceSpecs(columnDefs);
    if (specs.size === 0) return { context, labels: new Map<string, string>() };
    const ids = collectReferenceIds(selectedRow.visibleValues, specs);
    if (ids.length === 0) return { context, labels: new Map<string, string>() };
    const labels = await resolveReferenceLabels(session, ids, specs);
    const visibleValues = withReferenceLabels(selectedRow.visibleValues, specs, labels);
    return {
      context: {
        ...context,
        selectedRow: { ...selectedRow, visibleValues },
      },
      labels,
    };
  } catch {
    // 上下文可读化失败不阻断 AI 主流程：保持原快照（模型侧另有裸 id 清理兜底）。
    return { context, labels: new Map<string, string>() };
  }
}

/**
 * 文本里的裸记录 id 清理（JJI-010）：
 * - 已知引用 id → 换成解析出的名称；
 * - 其余业务实体记录 id 形态的 token → 换成中文占位。
 * 目的：AI 文本不外露内部数据库 id。
 */
export function scrubRecordIds(text: string, labels: ReadonlyMap<string, string> = new Map()): string {
  if (!text) return text;
  return text.replace(RECORD_ID_PATTERN, (token) => {
    const label = labels.get(token);
    if (label) return label;
    const [table, key] = token.split(":", 2);
    if (!table || !key) return token;
    if (!isSafeIdentifier(table)) return token;
    if (!SCRUBBABLE_TABLE_PREFIXES.some((prefix) => table.startsWith(prefix))) return token;
    return UNRESOLVED_REFERENCE_LABEL;
  });
}
