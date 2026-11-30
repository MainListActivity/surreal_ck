import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { Decimal, StringRecordId, type Surreal } from "surrealdb";
import type { AiContextSnapshot, GridColumnDef, ProposalDropRecord, RecordWriteProposal } from "@surreal-ck/shared";
import { getSessionKey, getSurrealSession, rememberResolvedLabels, tryGetSurrealSession, type ToolRequestContext } from "../execution-context";
import { runBoundedTool } from "./bounded-tool";
import { aggregateRecordsTool } from "./aggregate-tools";
import { isSafeIdentifier } from "./surreal-identifier";
import {
  collectReferenceIds,
  collectReferenceIdsByKeys,
  collectReferenceSpecs,
  labelsFromReferenceRows,
  readRowColumnDefs,
  resolveReferenceLabels,
  scrubRecordIds,
  toRecordIdString,
  UNRESOLVED_REFERENCE_LABEL,
  type ReferenceSpec,
  withReferenceLabels,
} from "./reference-display";
import { rememberAnchor, rememberAnchors, type RecordAnchor } from "../session/ai-session-memory";
import { ROUTER_RUNTIME_KEY } from "../workflows/router-workflow";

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

const SuggestionModeSchema = z.enum(["replace", "append"]);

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
    mode: SuggestionModeSchema.optional().describe("写入模式：replace=整体替换（默认）；append=在当前值末尾保留原文并追加"),
    separator: z.string().optional().describe("append 模式下原值与新增内容之间的分隔符，默认换行符"),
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
  const sheetRow = firstStatementRows<{ table_name: string; column_defs?: unknown }>(sheetResult)[0];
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
    fields: input.fields ?? readRowColumnDefs(sheetRow.column_defs),
  };
}

/** 用调用者 session 读关联记录预览。 */
async function resolveReferencesViaSession(
  session: Surreal,
  ids: string[],
): Promise<Record<string, unknown>[]> {
  if (ids.length === 0) return [];
  const result = await session.query(`SELECT * FROM $ids`, {
    ids: ids.map((id) => new StringRecordId(id)),
  });
  return firstStatementRows<Record<string, unknown>>(result);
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
      resourceId: toRecordIdString(item.resource_id) ?? String(item.resource_id),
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

const APPEND_BASIS_PATTERN = /(?:追加|补[充写]|保留原|不覆盖|在原.{0,12}基础|原意见.{0,8}保留|原内容.{0,8}保留|末尾(?:加入|补充|追加)|新增说明)/u;

/**
 * 防止「追加/保留原文」变成静默覆盖（JJI-NEW-003）：
 * 当显式指定 mode="append"，或 basis 明确宣称保留原值/追加而 suggestedValue 未包含原值时，
 * 自动把原值与新增内容合并为完整的待写入值，确保确认卡片与落库结果一致。
 */
function resolveEffectiveSuggestedValue(input: {
  currentValue: unknown;
  suggestedValue: unknown;
  basis: string;
  mode?: "replace" | "append";
  separator?: string;
}): unknown {
  if (input.mode !== "append" && !APPEND_BASIS_PATTERN.test(input.basis)) {
    return input.suggestedValue;
  }
  if (typeof input.currentValue !== "string" || typeof input.suggestedValue !== "string") {
    return input.suggestedValue;
  }
  const current = input.currentValue.trim();
  const addition = input.suggestedValue.trim();
  if (!current || !addition) {
    return input.suggestedValue;
  }
  if (addition.includes(current)) {
    return input.suggestedValue;
  }
  const separator = input.separator ?? "\n";
  return `${input.currentValue.replace(/\s+$/u, "")}${separator}${addition}`;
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
    const currentValue = input.values[key];
    proposals.push({
      field: key,
      currentValue,
      suggestedValue: resolveEffectiveSuggestedValue({
        currentValue,
        suggestedValue: suggestion.suggestedValue,
        basis: suggestion.basis,
        mode: suggestion.mode,
        separator: suggestion.separator,
      }),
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
  return field.fieldType !== "unknown" && field.fieldType !== "reference";
}

export const analyzeRowTool = createTool({
  id: "analyzeRow",
  description: [
    "为当前选中或已定位的目标记录生成字段补全提案。",
    "调用时传入目标记录所属的 workbookId、sheetId、recordId，工具会读取该记录的当前值和字段定义。",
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
        ? await resolveDisplayValues(session, context.values, context.fields, ctx)
        : context.values;
      const sessionKey = getSessionKey(ctx);
      if (session && sessionKey) {
        rememberAnchor(sessionKey, buildRecordAnchor({
          workbookId: parsed.workbookId ?? workbookIdFromContext(ctx),
          sheetId: parsed.sheetId,
          recordId: parsed.recordId,
          values,
          columnDefs: context.fields,
        }));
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

const RecordWriteProposalInputItemSchema = RowPatchProposalItemSchema.extend({
  mode: SuggestionModeSchema.optional().describe("写入模式：replace=整体替换（默认）；append=在当前值末尾保留原文并追加"),
  separator: z.string().optional().describe("append 模式下原值与新增内容之间的分隔符，默认换行符"),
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
    proposals: z.array(RecordWriteProposalInputItemSchema),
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
      const session = tryGetSurrealSession(ctx);
      const fields = session ? await resolveProposalFieldDefs(input.sheetId, session) : undefined;
      const authoritativeRow = session && input.operation === "update" && input.recordId
        ? await resolveAuthoritativeRecordValues(input.recordId, session)
        : undefined;
      // session/列定义不可用时透传（不引入强制 DB 依赖），此时无归一化、无丢弃可记。
      let proposals: z.infer<typeof RowPatchProposalItemSchema>[] = [];
      let dropped: ProposalDropRecord[] | undefined;
      if (fields) {
        const kept: z.infer<typeof RowPatchProposalItemSchema>[] = [];
        const lost: ProposalDropRecord[] = [];
        for (const item of input.proposals) {
          const key = normalizeProposalFieldKey(item.field, fields);
          if (!key) {
            lost.push({ field: item.field, reason: describeProposalDropReason(item.field, fields) });
            continue;
          }
          const isRef = fields.some((field) => field.key === key && field.fieldType === "reference");
          const rawCurrent = authoritativeRow && key in authoritativeRow ? authoritativeRow[key] : item.currentValue;
          const currentValue = isRef ? normalizeReferenceValue(rawCurrent) : rawCurrent;
          const suggestedValue = isRef
            ? normalizeReferenceValue(item.suggestedValue)
            : resolveEffectiveSuggestedValue({
                currentValue,
                suggestedValue: item.suggestedValue,
                basis: item.basis,
                mode: item.mode,
                separator: item.separator,
              });
          kept.push({
            field: key,
            currentValue,
            suggestedValue,
            basis: item.basis,
            confidence: item.confidence,
          });
        }
        proposals = kept;
        if (lost.length > 0) dropped = lost;
      } else {
        proposals = input.proposals.map(({ mode, separator, ...item }) => {
          const currentValue = authoritativeRow && item.field in authoritativeRow
            ? authoritativeRow[item.field]
            : item.currentValue;
          return {
            ...item,
            currentValue,
            suggestedValue: resolveEffectiveSuggestedValue({
              currentValue,
              suggestedValue: item.suggestedValue,
              basis: item.basis,
              mode,
              separator,
            }),
          };
        });
      }
      // 写回提案命中已有记录时记住锚点（JJI-012）：下一轮「上一轮那一条」可直接复用。
      const sessionKey = getSessionKey(ctx);
      if (sessionKey && input.operation === "update" && input.recordId) {
        const currentValues = Object.fromEntries(proposals.map((item) => [item.field, item.currentValue]));
        const values = session && fields ? await resolveDisplayValues(session, currentValues, fields, ctx) : currentValues;
        rememberAnchor(sessionKey, buildRecordAnchor({
          workbookId: workbookIdFromContext(ctx),
          sheetId: input.sheetId,
          recordId: input.recordId,
          values,
          columnDefs: fields ?? [],
        }));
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

async function resolveAuthoritativeRecordValues(
  recordId: string,
  session: Surreal,
): Promise<Record<string, unknown> | undefined> {
  try {
    const result = await session.query(`SELECT * FROM $record LIMIT 1`, {
      record: new StringRecordId(recordId),
    });
    return firstStatementRows<Record<string, unknown>>(result)[0];
  } catch {
    return undefined;
  }
}

/**
 * 读 sheet.column_defs 供提案字段归一。无调用者 session 或列定义缺失返回 undefined；
 * 存储形状是 field_type 蛇形键，归一化只依赖 key/label。
 */
async function resolveProposalFieldDefs(
  sheetId: string,
  session: Surreal,
): Promise<GridColumnDef[] | undefined> {
  const result = await session.query(`SELECT column_defs FROM $sheet LIMIT 1`, {
    sheet: new StringRecordId(sheetId),
  });
  const row = firstStatementRows<{ column_defs?: unknown }>(result)[0];
  const defs = readRowColumnDefs(row?.column_defs);
  return defs.length > 0 ? defs : undefined;
}

function normalizeReferenceValue(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map((item) => toRecordIdString(item) ?? item)
    : toRecordIdString(value) ?? value;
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
      const specs = collectReferenceSpecs(context.fields);
      const ids = collectReferenceIdsByKeys(context.values, specs.keys());
      const related = await resolveReferencesViaSession(db, ids);
      rememberResolvedLabels(ctx, labelsFromReferenceRows(related, specs));
      const items = related.map((row) => ({ ...row, id: toRecordIdString(row.id) ?? row.id }));
      return { source: "related-records" as const, items, citations: [] };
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
  ctx: ToolRequestContext | undefined,
): Promise<Record<string, unknown>> {
  const specs = collectReferenceSpecs(columnDefs);
  const ids = collectReferenceIds(values, specs);
  const labels = await resolveReferenceLabels(session, ids, specs);
  rememberResolvedLabels(ctx, labels);
  return withReferenceLabels(values, specs, labels);
}

/**
 * 批量解析多行里的引用 id → 名称。
 * 逐行解析会按行数放大查询次数，这里把所有行的 id 合并成一次解析。
 */
async function resolveRowLabels(
  session: Surreal,
  rows: readonly Record<string, unknown>[],
  specs: ReadonlyMap<string, ReferenceSpec>,
): Promise<Map<string, string>> {
  if (specs.size === 0 || rows.length === 0) return new Map<string, string>();
  const ids = new Set<string>();
  for (const row of rows) {
    for (const id of collectReferenceIds(row, specs)) ids.add(id);
  }
  if (ids.size === 0) return new Map<string, string>();
  return await resolveReferenceLabels(session, [...ids], specs);
}

/** 列定义筛出可在字段补全提案中修改的字段。 */
function anchorFields(columnDefs: readonly GridColumnDef[]): NonNullable<RecordAnchor["fields"]> {
  return columnDefs.filter(isEditableField).map(({ key, label, fieldType }) => ({ key, label, fieldType }));
}

/** 先用已解析引用与名称辨识记录，再补充金额、状态和其他业务值。 */
function buildAnchorLabel(values: Record<string, unknown>, columnDefs: readonly GridColumnDef[]): string {
  const byKey = new Map(columnDefs.map((column) => [column.key, column]));
  const entries = Object.entries(values).flatMap(([key, value]) => {
    if (SYSTEM_FIELDS.has(key)) return [];
    const column = byKey.get(key);
    const reference = column?.fieldType === "reference";
    const text = reference && Array.isArray(value)
      ? value.map(anchorScalar).filter(Boolean).join("、")
      : anchorScalar(value);
    return text ? [{ text, reference, name: `${key} ${column?.label ?? ""}` }] : [];
  });
  const preferred = [
    ...entries.filter(({ reference }) => reference),
    ...entries.filter(({ name }) => /name|名称|姓名|单位|title|标题|subject|主体/i.test(name)),
    entries.find(({ name }) => /amount|金额|数额|本金/i.test(name)),
    entries.find(({ name }) => /status|状态/i.test(name)),
    ...entries,
  ];
  return [...new Set(preferred.flatMap((entry) => entry ? [entry.text] : []))].slice(0, 3).join(" || ");
}

function anchorScalar(value: unknown): string {
  if (typeof value === "string") {
    const text = value.trim();
    return text === UNRESOLVED_REFERENCE_LABEL || scrubRecordIds(text) !== text ? "" : text;
  }
  if (typeof value === "number" || typeof value === "bigint" || value instanceof Decimal) return String(value);
  return "";
}

function workbookIdFromContext(ctx: ToolRequestContext | undefined): string | undefined {
  const runtime = ctx?.requestContext?.get(ROUTER_RUNTIME_KEY) as { userContext?: AiContextSnapshot } | undefined;
  return runtime?.userContext?.workbook?.id;
}

function buildRecordAnchor({ columnDefs, ...anchor }: {
  workbookId?: string;
  sheetId: string;
  recordId: string;
  values: Record<string, unknown>;
  columnDefs: readonly GridColumnDef[];
}): Omit<RecordAnchor, "updatedAt" | "listPosition"> {
  return { ...anchor, label: buildAnchorLabel(anchor.values, columnDefs), fields: anchorFields(columnDefs) };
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
    "向用户列举结果时，每条都用已解析名称（如债权人名称）搭配申报金额、审查状态等业务字段辨识。严禁输出内部记录 ID 或截断片段，例如「记录 3effcd65…」。",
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
      const sheetRow = firstStatementRows<{ table_name: string; column_defs?: unknown }>(sheetResult)[0];
      if (!sheetRow) {
        throw new Error(`找不到数据表定义: ${sheetId}`);
      }
      // field 只允许落到已声明列的 key/label 上——既避免模型幻觉字段，也保证下界查询不拼接任意标识符。
      const columnDefs = readRowColumnDefs(sheetRow.column_defs);
      const fieldKey = normalizeProposalFieldKey(field, columnDefs);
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
      const specs = collectReferenceSpecs(columnDefs);
      const labels = await resolveRowLabels(db, rawRows, specs);
      const matches = rawRows.flatMap((row) => {
        const id = toRecordIdString(row.id);
        if (!id) return [];
        const values = Object.fromEntries(Object.entries(row).filter(([key]) => !SYSTEM_FIELDS.has(key)));
        return [{ id, values: withReferenceLabels(values, specs, labels) }];
      });
      const workbookId = workbookIdFromContext(ctx);
      const anchors = matches.map(({ id: recordId, values }) => buildRecordAnchor({
        workbookId, sheetId, recordId, values, columnDefs,
      }));
      rememberAnchors(getSessionKey(ctx), anchors);
      rememberResolvedLabels(ctx, labels);
      rememberResolvedLabels(ctx, anchors.flatMap(({ recordId, label }) => label ? [[recordId, label] as const] : []));
      return {
        matches,
        truncated: rawRows.length >= effectiveLimit,
        returned: matches.length,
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
