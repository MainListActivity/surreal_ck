import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { StringRecordId, type Surreal } from "surrealdb";
import type { GridColumnDef, ProposalDropRecord, RecordWriteProposal } from "@surreal-ck/shared";
import { getSessionKey, getSurrealSession, type ToolRequestContext } from "../execution-context";
import { runBoundedTool } from "./bounded-tool";
import { aggregateRecordsTool } from "./aggregate-tools";
import { isSafeIdentifier } from "./surreal-identifier";
import {
  collectReferenceIds,
  collectReferenceIdsByKeys,
  collectReferenceSpecs,
  resolveReferenceLabels,
  withReferenceLabels,
} from "./reference-display";
import { rememberAnchor } from "../session/ai-session-memory";

const SYSTEM_FIELDS = new Set(["id", "workspace", "created_by", "created_at", "updated_at"]);

/** SurrealDB SDK query() 返回「每条语句结果」数组；取第一条语句行集。 */
function firstStatementRows<T>(queryResult: unknown): T[] {
  if (!Array.isArray(queryResult)) return [];
  const first = queryResult[0];
  return Array.isArray(first) ? (first as T[]) : [];
}

const ConfidenceSchema = z.enum(["high", "medium", "low"]);

const GridColumnDefSchema = z.object({
  key: z.string(),
  label: z.string(),
  fieldType: z.string(),
  required: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  constraints: z.record(z.string(), z.unknown()).optional(),
  dateFormat: z.string().optional(),
  referenceTable: z.string().optional(),
  referenceSheetId: z.string().optional(),
  referenceMultiple: z.boolean().optional(),
  referenceDisplayKey: z.string().optional(),
});

const RowPatchProposalItemSchema = z.object({
  field: z.string(),
  currentValue: z.unknown(),
  suggestedValue: z.unknown(),
  basis: z.string(),
  confidence: ConfidenceSchema,
});

const ProposalDropRecordSchema = z.object({
  field: z.string(),
  reason: z.enum(["unknown-field", "ambiguous-label", "non-editable"]),
});

const RowPatchProposalIntentSchema = z.object({
  intent: z.object({
    type: z.literal("row-patch-proposal"),
    sheetId: z.string(),
    recordId: z.string(),
    proposals: z.array(RowPatchProposalItemSchema),
    dropped: z.array(ProposalDropRecordSchema).optional(),
  }),
});

const RecordWriteProposalIntentSchema = z.object({
  intent: z.object({
    type: z.literal("record-write-proposal"),
    operation: z.enum(["create", "update"]),
    sheetId: z.string(),
    recordId: z.string().optional(),
    proposals: z.array(RowPatchProposalItemSchema),
    dropped: z.array(ProposalDropRecordSchema).optional(),
  }),
});

const AnalyzeRowInputSchema = z.object({
  workbookId: z.string().optional().describe("当前工作簿 record id，例如 workbook:demo；当未直接提供 values/fields 时必填"),
  sheetId: z.string().describe("当前数据表 record id，例如 sheet:items"),
  recordId: z.string().describe("当前选中记录 record id，例如 ent_item:abc"),
  values: z.record(z.string(), z.unknown()).optional().describe("当前选中记录的字段值；缺省时 tool 通过 workbookId/sheetId/recordId 读取"),
  fields: z.array(GridColumnDefSchema).optional().describe("当前数据表字段定义；缺省时 tool 通过 workbookId/sheetId 读取"),
  suggestions: z.array(z.object({
    field: z.string(),
    suggestedValue: z.unknown(),
    basis: z.string(),
    confidence: ConfidenceSchema,
  })).describe("基于当前记录和关联上下文生成的字段补全建议"),
});

export type RowSuggestion = z.infer<typeof AnalyzeRowInputSchema>["suggestions"][number];

type RowContextInput = {
  workbookId?: string;
  sheetId: string;
  recordId: string;
  values?: Record<string, unknown>;
  fields?: GridColumnDef[];
};

/**
 * 读取当前行的 values + 字段定义。
 * - 调用方已传 values+fields 时纯返回，不碰 DB；
 * - 否则用调用者 session 读 sheet.column_defs（字段定义）和真实数据表里的当前记录。
 */
async function resolveRowContext(
  input: RowContextInput,
  session?: Surreal,
): Promise<{ values: Record<string, unknown>; fields: GridColumnDef[] }> {
  if (input.values && input.fields) {
    return { values: input.values, fields: input.fields };
  }

  if (!session) {
    throw new Error("analyzeRow 需要调用者 session 才能读取当前记录和字段定义");
  }

  const sheetResult = await session.query(
    `SELECT table_name, column_defs FROM $sheet LIMIT 1`,
    { sheet: new StringRecordId(input.sheetId) },
  );
  const sheetRow = firstStatementRows<{ table_name: string; column_defs: GridColumnDef[] }>(sheetResult)[0];
  if (!sheetRow) {
    throw new Error(`找不到数据表定义: ${input.sheetId}`);
  }

  const recordResult = await session.query(`SELECT * FROM $record LIMIT 1`, {
    record: new StringRecordId(input.recordId),
  });
  const row = firstStatementRows<Record<string, unknown>>(recordResult)[0];
  if (!row) {
    throw new Error(`当前数据表中找不到记录: ${input.recordId}`);
  }

  return {
    values: input.values ?? row,
    fields: input.fields ?? sheetRow.column_defs ?? [],
  };
}

/** 用调用者 session 读关联记录预览。 */
async function resolveReferencesViaSession(
  session: Surreal,
  ids: string[],
): Promise<{ items: unknown[] }> {
  if (ids.length === 0) return { items: [] };
  const result = await session.query(`SELECT * FROM $ids`, {
    ids: ids.map((id) => new StringRecordId(id)),
  });
  return { items: firstStatementRows<unknown>(result) };
}

type RecordResourceRow = {
  resource_id: unknown;
  title: unknown;
  summary: unknown;
  source_url?: unknown;
  evidence?: unknown;
};

async function resolveRecordResourcesViaSession(
  session: Surreal,
  recordId: string,
): Promise<{
  items: RecordResourceRow[];
  citations: Array<{
    index: number;
    resourceId: string;
    title: string;
    sourceUrl?: string;
    evidence?: Array<{ order: number; text: string }>;
  }>;
}> {
  const result = await session.query(
    `SELECT
      in.id AS resource_id,
      in.title AS title,
      in.summary AS summary,
      in.source_url AS source_url,
      in.evidence AS evidence,
      created_at
    FROM $record<-resource_record_link
    ORDER BY created_at DESC`,
    { record: new StringRecordId(recordId) },
  );
  const items = firstStatementRows<RecordResourceRow>(result);
  return {
    items,
    citations: items.map((item, index) => ({
      index: index + 1,
      resourceId: String(item.resource_id),
      title: String(item.title),
      sourceUrl: typeof item.source_url === "string" ? item.source_url : undefined,
      evidence: Array.isArray(item.evidence)
        ? item.evidence.flatMap((entry) => {
            if (!entry || typeof entry !== "object") return [];
            const value = entry as { order?: unknown; text?: unknown };
            return typeof value.order === "number" && typeof value.text === "string"
              ? [{ order: value.order, text: value.text }]
              : [];
          }).slice(0, 3)
        : undefined,
    })),
  };
}

/**
 * 提案 field 归一：模型有时照抄列 label 而非存储 key（QA 曾报 status/field_2 不一致）。
 * key 精确命中原样返回；label 唯一命中归一到 key；歧义或未知返回 undefined（丢弃）。
 */
function normalizeProposalFieldKey(
  field: string,
  fields: ReadonlyArray<Pick<GridColumnDef, "key" | "label">>,
): string | undefined {
  if (fields.some((item) => item.key === field)) return field;
  const byLabel = fields.filter((item) => item.label === field);
  return byLabel.length === 1 ? byLabel[0]!.key : undefined;
}

/**
 * 归一化丢弃原因（PG-1 诊断 §3.3-2：静默丢弃无计数无提示）。
 * 与 normalizeProposalFieldKey 同规则，返回机器可读原因供 intent.dropped 带回。
 */
function describeProposalDropReason(
  field: string,
  fields: ReadonlyArray<Pick<GridColumnDef, "key" | "label">>,
): ProposalDropRecord["reason"] {
  if (fields.some((item) => item.key === field)) return "unknown-field";
  const byLabel = fields.filter((item) => item.label === field);
  return byLabel.length > 1 ? "ambiguous-label" : "unknown-field";
}

function buildRowPatchProposal(input: {
  sheetId: string;
  recordId: string;
  values: Record<string, unknown>;
  fields: GridColumnDef[];
  suggestions: RowSuggestion[];
}): z.infer<typeof RowPatchProposalIntentSchema>["intent"] {
  const editableFields = new Set(
    input.fields
      .filter((field) => isEditableField(field))
      .map((field) => field.key),
  );

  const proposals: z.infer<typeof RowPatchProposalIntentSchema>["intent"]["proposals"] = [];
  const dropped: ProposalDropRecord[] = [];
  for (const suggestion of input.suggestions) {
    const key = normalizeProposalFieldKey(suggestion.field, input.fields);
    if (!key) {
      dropped.push({ field: suggestion.field, reason: describeProposalDropReason(suggestion.field, input.fields) });
      continue;
    }
    if (!editableFields.has(key)) {
      dropped.push({ field: suggestion.field, reason: "non-editable" });
      continue;
    }
    proposals.push({
      field: key,
      currentValue: input.values[key],
      suggestedValue: suggestion.suggestedValue,
      basis: suggestion.basis,
      confidence: suggestion.confidence,
    });
  }

  return {
    type: "row-patch-proposal",
    sheetId: input.sheetId,
    recordId: input.recordId,
    proposals,
    ...(dropped.length > 0 ? { dropped } : {}),
  };
}

function isEditableField(field: GridColumnDef): boolean {
  if (!field.key || SYSTEM_FIELDS.has(field.key)) return false;
  return field.fieldType !== "unknown";
}

export const analyzeRowTool = createTool({
  id: "analyzeRow",
  description: [
    "为当前选中记录生成字段补全提案。",
    "调用时传入用户上下文中的 workbookId、sheetId、recordId；tool 会通过主进程服务读取当前行 values 和字段定义。",
    "只返回需要用户确认的 row-patch-proposal，不直接写入数据库。",
  ].join(" "),
  inputSchema: AnalyzeRowInputSchema,
  outputSchema: RowPatchProposalIntentSchema,
  execute: async (input, ctx) =>
    runBoundedTool("analyzeRow", ctx as ToolRequestContext, async () => {
      const parsed = input as z.infer<typeof AnalyzeRowInputSchema>;
      // values+fields 已齐时不需要 session；否则取调用者 session 读取
      const session = (parsed.values && parsed.fields) ? undefined : getSurrealSession(ctx as ToolRequestContext);
      const context = await resolveRowContext(parsed, session);
      // 引用列的值换成可辨识名称（JJI-010）；当前值里出现裸记录 id 会被模型原样写进答复。
      const values = session
        ? (await resolveDisplayValues(session, context.values, context.fields)).display
        : context.values;
      if (session) {
        rememberRecordAnchor(ctx as ToolRequestContext, {
          ...(parsed.workbookId ? { workbookId: parsed.workbookId } : {}),
          sheetId: parsed.sheetId,
          recordId: parsed.recordId,
          values,
          columnDefs: context.fields,
        });
      }
      return {
        intent: buildRowPatchProposal({
          sheetId: parsed.sheetId,
          recordId: parsed.recordId,
          values,
          fields: context.fields,
          suggestions: parsed.suggestions,
        }),
      };
    }),
});

export const proposeRecordWriteTool = createTool({
  id: "proposeRecordWrite",
  description: [
    "为目标数据表生成创建或更新记录的逐字段写入提案。",
    "只返回 record-write-proposal，不执行数据库写入；用户确认后由前端数据表运行时提交。",
    "更新记录时必须提供 recordId。",
  ].join(" "),
  inputSchema: z.object({
    operation: z.enum(["create", "update"]),
    sheetId: z.string(),
    recordId: z.string().optional(),
    proposals: z.array(RowPatchProposalItemSchema),
  }).superRefine((value, ctx) => {
    if (value.operation === "update" && !value.recordId) {
      ctx.addIssue({ code: "custom", path: ["recordId"], message: "更新记录时必须提供 recordId" });
    }
  }),
  outputSchema: RecordWriteProposalIntentSchema,
  execute: async (input, ctx) =>
    runBoundedTool("proposeRecordWrite", ctx as ToolRequestContext, async () => {
      // 有调用者 session 时按 sheet.column_defs 归一提案字段名（label→存储 key、丢弃未知字段）；
      // session/列定义不可用时保持透传（不引入强制 DB 依赖）。
      const fields = await resolveProposalFieldDefs(input.sheetId, ctx as ToolRequestContext);
      // session/列定义不可用时透传（不引入强制 DB 依赖），此时无归一化、无丢弃可记。
      let proposals = input.proposals;
      let dropped: ProposalDropRecord[] | undefined;
      if (fields) {
        const kept: typeof proposals = [];
        const lost: ProposalDropRecord[] = [];
        for (const item of input.proposals) {
          const key = normalizeProposalFieldKey(item.field, fields);
          if (key) kept.push({ ...item, field: key });
          else lost.push({ field: item.field, reason: describeProposalDropReason(item.field, fields) });
        }
        proposals = kept;
        if (lost.length > 0) dropped = lost;
      }
      // 写回提案命中已有记录时记住锚点（JJI-012）：下一轮「上一轮那一条」可直接复用。
      if (input.operation === "update" && input.recordId) {
        rememberRecordAnchor(ctx as ToolRequestContext, {
          sheetId: input.sheetId,
          recordId: input.recordId,
          values: Object.fromEntries(proposals.map((item) => [item.field, item.currentValue])),
          columnDefs: fields ?? [],
        });
      }
      return {
        intent: {
          type: "record-write-proposal" as const,
          operation: input.operation,
          sheetId: input.sheetId,
          ...(input.recordId ? { recordId: input.recordId } : {}),
          proposals,
          ...(dropped ? { dropped } : {}),
        } satisfies RecordWriteProposal,
      };
    }),
});

/**
 * 读 sheet.column_defs 供提案字段归一。无调用者 session 或列定义缺失返回 undefined；
 * 存储形状是 field_type 蛇形键，归一化只依赖 key/label。
 */
async function resolveProposalFieldDefs(
  sheetId: string,
  ctx: ToolRequestContext,
): Promise<GridColumnDef[] | undefined> {
  let session: Surreal;
  try {
    session = getSurrealSession(ctx);
  } catch {
    return undefined;
  }
  const result = await session.query(`SELECT column_defs FROM $sheet LIMIT 1`, {
    sheet: new StringRecordId(sheetId),
  });
  const row = firstStatementRows<{ column_defs?: unknown }>(result)[0];
  const raw = Array.isArray(row?.column_defs) ? row.column_defs : [];
  const defs = raw.flatMap((item) => {
    const key = (item as { key?: unknown })?.key;
    return typeof key === "string" && key.length > 0
      ? [{ key, label: String((item as { label?: unknown })?.label ?? "") } as GridColumnDef]
      : [];
  });
  return defs.length > 0 ? defs : undefined;
}

const FetchRelatedRecordsOutputSchema = z.object({
  source: z.enum(["record-resources", "related-records"]),
  items: z.array(z.unknown()),
  citations: z.array(z.object({
    index: z.number().int().positive(),
    resourceId: z.string(),
    title: z.string(),
    sourceUrl: z.string().optional(),
    evidence: z.array(z.object({ order: z.number().int().nonnegative(), text: z.string() })).optional(),
  })),
});

export const fetchRelatedRecordsTool = createTool({
  id: "fetchRelatedRecords",
  description: "优先读取当前业务记录关联的资源并返回 citations；没有关联资源时回退读取 reference 字段指向的记录预览。",
  inputSchema: z.object({
    workbookId: z.string().optional(),
    sheetId: z.string().optional(),
    recordId: z.string().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
    fields: z.array(GridColumnDefSchema).optional(),
  }),
  outputSchema: FetchRelatedRecordsOutputSchema,
  execute: async ({ workbookId, sheetId, recordId, values, fields }, ctx) =>
    runBoundedTool("fetchRelatedRecords", ctx as ToolRequestContext, async () => {
      const db = getSurrealSession(ctx as ToolRequestContext);
      const context = sheetId && recordId
        ? await resolveRowContext({
            workbookId,
            sheetId,
            recordId,
            values,
            fields: fields as GridColumnDef[] | undefined,
          }, db)
        : { values: values ?? {}, fields: (fields ?? []) as GridColumnDef[] };
      if (recordId) {
        const resources = await resolveRecordResourcesViaSession(db, recordId);
        if (resources.items.length > 0) {
          return { source: "record-resources" as const, ...resources };
        }
      }
      const referenceKeys = context.fields
        .filter((field) => field.fieldType === "reference")
        .map((field) => field.key);
      const ids = collectReferenceIdsByKeys(context.values, referenceKeys);
      const related = await resolveReferencesViaSession(db, ids);
      return { source: "related-records" as const, items: related.items, citations: [] };
    }),
});

// ─── 引用可读化与锚点记忆（JJI-010 / JJI-012） ─────────────────────────────────

/**
 * 把一行值里的引用 id 换成可辨识名称（债权人姓名/单位名称）。
 * 解析走调用者会话（权限范围内），解析不出来时用中文占位，绝不把裸 id 交给模型。
 */
async function resolveDisplayValues(
  session: Surreal,
  values: Record<string, unknown>,
  columnDefs: readonly unknown[],
): Promise<{ display: Record<string, unknown>; labels: Map<string, string> }> {
  const specs = collectReferenceSpecs(columnDefs);
  if (specs.size === 0) return { display: values, labels: new Map<string, string>() };
  const ids = collectReferenceIds(values, specs);
  if (ids.length === 0) return { display: values, labels: new Map<string, string>() };
  const labels = await resolveReferenceLabels(session, ids, specs);
  return { display: withReferenceLabels(values, specs, labels), labels };
}

/**
 * 批量解析多行里的引用 id → 名称。
 * 逐行解析会按行数放大查询次数，这里把所有行的 id 合并成一次解析。
 */
async function resolveRowLabels(
  session: Surreal,
  rows: readonly Record<string, unknown>[],
  columnDefs: readonly unknown[],
): Promise<Map<string, string>> {
  const specs = collectReferenceSpecs(columnDefs);
  if (specs.size === 0 || rows.length === 0) return new Map<string, string>();
  const ids = new Set<string>();
  for (const row of rows) {
    for (const id of collectReferenceIds(row, specs)) ids.add(id);
  }
  if (ids.size === 0) return new Map<string, string>();
  return await resolveReferenceLabels(session, [...ids], specs);
}

/** 列定义 → 锚点用的字段清单（key + 显示名）。 */
function anchorFields(columnDefs: readonly unknown[]): Array<{ key: string; label: string }> {
  if (!Array.isArray(columnDefs)) return [];
  return columnDefs.flatMap((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const def = raw as { key?: unknown; label?: unknown };
    if (typeof def.key !== "string" || !def.key) return [];
    return [{ key: def.key, label: typeof def.label === "string" ? def.label : def.key }];
  });
}

/**
 * 锚点标签：优先「名称类」字段（名称/姓名/单位/标题…），其次第一个非空业务值。
 * 标签给模型看，必须可辨识——不能是一串裸 id。
 */
function buildAnchorLabel(values: Record<string, unknown>): string {
  const entries = Object.entries(values).filter(([key, value]) => {
    if (SYSTEM_FIELDS.has(key)) return false;
    return value !== null && value !== undefined && value !== "";
  });
  const named = entries.filter(([key]) => /name|名称|姓名|单位|title|标题|subject|主体/i.test(key));
  const picked = (named.length > 0 ? named : entries).slice(0, 3);
  return picked
    .map(([, value]) => {
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "bigint") return String(value);
      return null;
    })
    .filter((value): value is string => Boolean(value))
    .join(" || ");
}

/**
 * 记住一条记录锚点（JJI-012）：同一会话里下一轮说「上一轮那一条」时能被复用。
 * 会话键由执行器解析后透传（tool 不自行查库）；取不到时静默跳过——
 * 记忆是增强项，不能因此中断工具调用。
 */
function rememberRecordAnchor(
  ctx: ToolRequestContext,
  anchor: {
    workbookId?: string;
    sheetId: string;
    recordId: string;
    values: Record<string, unknown>;
    columnDefs: readonly unknown[];
  },
): void {
  try {
    const sessionKey = getSessionKey(ctx);
    if (!sessionKey) return;
    rememberAnchor(sessionKey, {
      ...(anchor.workbookId ? { workbookId: anchor.workbookId } : {}),
      sheetId: anchor.sheetId,
      recordId: anchor.recordId,
      label: buildAnchorLabel(anchor.values),
      values: anchor.values,
      fields: anchorFields(anchor.columnDefs),
    });
  } catch {
    // 记忆失败不影响主流程。
  }
}

const FindRecordsOutputSchema = z.object({
  matches: z.array(z.object({
    id: z.string(),
    values: z.record(z.string(), z.unknown()),
  })),
  /** 命中数达到查询上限：结果可能不完整，不得当作全量结论。 */
  truncated: z.boolean(),
  /** 实际返回条数。 */
  returned: z.number().int().nonnegative(),
});

/**
 * 按字段值定位数据表中的记录。产物是纯数据（无 intent），
 * 不会触发 executor 的挂起信号——find → 再生成提案都在同一个子任务内完成。
 */
export const findRecordsTool = createTool({
  id: "findRecords",
  description: [
    "在指定数据表中按字段值检索记录，用于定位要分析或写入的目标行。",
    "传入 sheetId、要匹配的字段（key 或显示名）与期望值，返回匹配记录的 id 与当前字段值；不执行任何写入。",
    "定位字段未填写的记录时传 match=is_missing，匹配未设置、NULL 或空字符串，零值仍表示已填写。",
    "唯一命中后把返回的 id 作为 recordId 传给 analyzeRow 或 proposeRecordWrite；多条命中时在回答中列出候选让用户选择。",
    "本工具有条数上限（默认 10，最多 20）：统计全表数量或金额必须改用 aggregateRecords。",
  ].join(" "),
  inputSchema: z.object({
    sheetId: z.string().describe("目标数据表 record id，例如 sheet:items"),
    field: z.string().describe("要匹配的字段 key 或显示名"),
    match: z.enum(["contains", "is_missing"]).optional().describe("默认 contains；is_missing 筛选未填写的字段"),
    value: z.string().optional().describe("contains 时必填，比较不区分大小写；is_missing 时省略"),
    limit: z.number().int().min(1).max(20).optional().describe("最多返回条数，默认 10"),
  }).refine(({ match, value }) => match === "is_missing" || value !== undefined, {
    path: ["value"],
    message: "包含匹配需要提供要匹配的字段值。",
  }),
  outputSchema: FindRecordsOutputSchema,
  execute: async ({ sheetId, field, match, value, limit }, ctx) =>
    runBoundedTool("findRecords", ctx as ToolRequestContext, async () => {
      const db = getSurrealSession(ctx as ToolRequestContext);
      const sheetResult = await db.query(
        `SELECT table_name, column_defs FROM $sheet LIMIT 1`,
        { sheet: new StringRecordId(sheetId) },
      );
      const sheetRow = firstStatementRows<{ table_name: string; column_defs?: GridColumnDef[] }>(sheetResult)[0];
      if (!sheetRow) {
        throw new Error(`找不到数据表定义: ${sheetId}`);
      }
      // field 只允许落到已声明列的 key/label 上——既避免模型幻觉字段，也保证下界查询不拼接任意标识符。
      const fieldKey = normalizeProposalFieldKey(field, sheetRow.column_defs ?? []);
      if (!fieldKey) return { matches: [], truncated: false, returned: 0 };
      if (!isSafeIdentifier(fieldKey)) throw new Error("搜索字段名不合法。");
      const effectiveLimit = limit ?? 10;
      const missing = match === "is_missing";
      const predicate = missing
        ? `${fieldKey} IS NONE OR ${fieldKey} IS NULL OR ${fieldKey} = ""`
        : `string::contains(string::lowercase(<string>(${fieldKey} ?? "")), $q)`;
      const rows = await db.query(
        `SELECT * FROM type::table($table)
         WHERE ${predicate}
         LIMIT $lim`,
        {
          table: sheetRow.table_name, lim: effectiveLimit,
          ...(missing ? {} : { q: value?.trim().toLowerCase() ?? "" }),
        },
      );
      const rawRows = firstStatementRows<Record<string, unknown>>(rows);
      // 引用列的值批量换成可辨识名称（JJI-010）：一次解析全部 id，裸 id 不进模型上下文。
      const labels = await resolveRowLabels(db, rawRows, sheetRow.column_defs ?? []);
      const matches: Array<{ id: string; values: Record<string, unknown> }> = [];
      for (const row of rawRows) {
        const id = String(row.id);
        const display = withReferenceLabels(
          row,
          collectReferenceSpecs(sheetRow.column_defs ?? []),
          labels,
        );
        matches.push({ id, values: display });
        rememberRecordAnchor(ctx as ToolRequestContext, {
          sheetId,
          recordId: id,
          values: display,
          columnDefs: sheetRow.column_defs ?? [],
        });
      }
      return {
        matches,
        truncated: rawRows.length >= effectiveLimit,
        returned: rawRows.length,
      };
    }),
});

export const ROW_ANALYSIS_TOOLS = {
  aggregateRecords: aggregateRecordsTool,
  analyzeRow: analyzeRowTool,
  fetchRelatedRecords: fetchRelatedRecordsTool,
  findRecords: findRecordsTool,
  proposeRecordWrite: proposeRecordWriteTool,
} as const;
