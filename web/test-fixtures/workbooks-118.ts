// Historical client contract fixture: workbooks.ts at 837dfb6f1ce552138aa773dc02b6c5735b8dc5f9.
// The implementation is unchanged; only relative import paths are relocated. Never import from application code.
import { isWriteOutcomeUnconfirmed } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { createWorkbookList, recordToWorkbook } from "../src/lib/workbook-list";
export { filterWorkbooksByQuery } from "../src/lib/workbook-list";
import { editorRuntime } from "../src/lib/i18n/editor-runtime";
import { notifyCapacityGaps } from "../src/lib/quota/rejection";
import { currentLocale } from "../src/lib/i18n/locale";
import { workbookWriteEn } from "../src/lib/i18n/workbook-write.en";
import { workbookWriteZh } from "../src/lib/i18n/workbook-write.zh";
import {
  buildSurrealFieldSchema,
  coerceGridFieldValue,
  gridColumnToStoredDef,
} from "@surreal-ck/shared/field-schema";
import {
  extractNativeQuotaError,
  mapQuotaFailure,
  computeEntityCapacityNeed,
  describeCapacityGaps,
  evaluateEntityCapacity,
} from "@surreal-ck/shared/native-quota";
import type { QuotaApiWorkspaceView } from "@surreal-ck/shared/native-quota";
import { buildRecordQuotaGuardSurql } from "@surreal-ck/shared/resource-quota";
import { buildEntityTableMemberPermissions } from "@surreal-ck/shared/entity-table-permissions";
import type {
  DashboardBuilderSpec,
  GridColumnDef,
  RecordIdString,
  WorkbookTemplateDashboardWidget,
  WorkbookTemplateDefaultDashboard,
} from "@surreal-ck/shared/dto";
import { assertWorkspaceConnectionWritable, BULK_WRITE_MIN_ROWS, withBulkWrites, type SurrealConn } from "../src/lib/surreal";
import { describeWriteError, isWritePermissionError } from "../src/lib/workbook-data";
import { issueFromCapacity, issueFromWriteCause, writeIssueText, type WriteIssue } from "../src/lib/write-issue";
import { quotaExceededMessage } from "../src/lib/quota/presentation";
import { recordIdentityEquals, toRecordId } from "../src/lib/record-id";
import { checkImportCommit, ImportWriteUnconfirmed, isImportWriteUnconfirmed, type CsvCommitStore, type CsvCommitMarker } from "../src/lib/import-write-ack";
import { compileDashboardWidgetQuery } from "../src/lib/dashboard-query";
import {
  convertCsvImportRows,
  csvImportDateFormat,
  type CsvImportField,
  type CsvImportFieldType,
} from "../src/lib/csv-import";
import type { ParsedXlsxSheet } from "../src/lib/xlsx-import";

/**
 * workbook 列表项——直连读 `workbook` 表的裁剪形态。
 *
 * 新模型下 workbook 表不带 workspace 字段（跨 workspace 隔离靠 db 边界），也没有
 * folder 表，所以这里**不**带 workspaceId / folderId。「最近打开」等 scope 信息属于
 * 后端 Workspace Scope Module，不塞进 workbook 表。
 */
export type WorkbookRow = {
  id: RecordIdString;
  name: string;
  /**
   * 工作簿「类型」= 它由哪个业务模板生成。底层只存这个不透明的 `workbook_template`
   * record 引用；为空 = 空白工作簿（合法常态，不是草稿）。卡片据此向模板 store
   * 解析图标 / 强调色 / 类型名，不再用字符串硬猜。
   */
  templateRef?: RecordIdString;
  updatedAt?: string;
  createdBy?: string;
  lifecycle?: "active" | "trash";
  trashExpiresAt?: string;
};

export type WorkbooksState = {
  loading: boolean;
  error: string | null;
  /**
   * 导入向导自己的错误。导入失败（含建表权限拒绝）只落这里，由向导展示；
   * 关闭向导时用 {@link createWorkbooksStore.clearImportError} 清掉，
   * 不触碰 `error`（列表读取、重命名等其他错误仍保留在页面）。
   */
  importError: string | null;
  writeIssue: WriteIssue | null;
  workbooks: WorkbookRow[];
  trashWorkbooks: WorkbookRow[];
};

export type WorkbooksSnapshot = WorkbooksState;

export type WorkbooksDeps = {
  getConn: () => SurrealConn;
  /** 随机 key 系统边界；生产环境使用 Web Crypto，集成测试可注入确定序列。 */
  generateKey?: () => string;
  /**
   * 工作区配额视图（可选）。提供时 create() 先按 INFO FOR QUOTA 读回的规则
   * 预检实体表容量：可判定的不足给出所需/缺口提示且不发起写入；视图缺失、
   * selector 细节不回（participant）或账本不可信时照常写入，由引擎配额原子
   * 兜底——预检只是友好提示，永远不放宽边界。
   */
  getWorkspaceQuotaView?: () => Promise<QuotaApiWorkspaceView | null>;
  /** 镜像进 runes，使组件响应式更新。纯逻辑层不依赖它。 */
  onChange?: (snapshot: WorkbooksSnapshot) => void;
  importReadbackDelays?: number[];
  csvCommitStore?: () => CsvCommitStore | undefined;
};
export type CsvImportCheck = () => Promise<CsvWorkbookImportResult | null>;

export type CsvWorkbookImportInput = {
  workbookName: string;
  sheetLabel: string;
  fields: CsvImportField[];
  rows: string[][];
  onChecking?: (check: CsvImportCheck) => void;
};

export type CsvWorkbookImportResult = {
  workbook: WorkbookRow;
  importedCount: number;
  skippedCount: number;
  fieldCount?: number;
  fields: Array<{ label: string; fieldType: CsvImportFieldType }>;
};

export type XlsxWorkbookImportInput = {
  workbookName: string;
  sheets: ParsedXlsxSheet[];
  batch?: { id: string };
};

export type XlsxWorkbookImportResult = {
  workbook: WorkbookRow;
  sheets: Array<{
    sheetName: string;
    importedCount: number;
    skippedCount: number;
    rejected?: Array<{ rowNumber: number; field: string; reason: string; sourceCells: string[] }>;
  }>;
};

function workbookCopy() {
  return currentLocale.current === "en" ? workbookWriteEn : workbookWriteZh;
}

/** 新建空白工作簿的默认列：仅一个必填文本 name 列。用户后续自行 addField 扩展。 */
const defaultBlankColumn = (): GridColumnDef => ({
  key: "name",
  label: workbookCopy().defaultNameColumn,
  fieldType: "text",
  required: true,
});

/**
 * 16 位 hex 随机 key，用于 workbook / sheet 的 RecordId 以及推导实体表名。
 * 浏览器侧没有 Bun.hash，用 crypto 随机数即可——不需要确定性，只要唯一且是合法 record id。
 */
function randomKey(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 由 workbook key 推导实体表名 `ent_<wbKey>_main`。
 * 新模型下跨 workspace 隔离靠 db 边界，表名不再带 workspace 前缀（对比 legacy
 * generateEntityTableName 的 `ent_<wsKey>_<wbKey>`）；唯一性由 wbKey 保证。
 */
export function entityTableNameForWorkbook(wbKey: string): string {
  return `ent_${wbKey}_main`;
}

/**
 * 把「建全部实体表 DDL + 建 workbook + 建全部 sheet」拼成单条多语句
 * SurrealQL，外包 `BEGIN/COMMIT` 保证原子性：任一步失败整体回滚，不留半成品工作簿。
 *
 * - 实体表沿用 006-tables-grid 的 `SCHEMALESS CHANGEFEED 7d` 形态 + created_at/updated_at
 *   系统字段；业务列由 {@link buildSurrealFieldSchema} 生成（与 defineField / 后端模板同口径）。
 *   不带 workspace 字段（db 边界隔离）。
 * - 实体表是动态建的，不在静态模板 schema 里，所以它的 record_activity event 必须在
 *   建表时一并 `DEFINE`（HR-15）：数据行 CREATE/UPDATE → `record.write`、DELETE → `record.delete`
 *   时引擎自动 `CREATE activity_event`，归因由 activity_event.actor 的 DEFAULT
 *   fn::current_user() 负责（010）——前端零埋点。这是 DDL，与建表同一会话（admin）。
 * - workbook / 全部 sheet 用 JS 预生成的 key 显式建 RecordId，使表名能在建表前先算出来。
 * - 表名 / 字段名来自受控来源（randomKey + 固定列定义），不接受用户输入，无注入面；
 *   name / label 等用户值走 $bindings。
 * - 返回的 workbook id 来自预生成 key，不依赖多语句事务的返回值位置。
 */
export type CreateWorkbookOptions = {
  /** 业务列定义；缺省只建一个必填文本 name 列。从模板建时传模板的 column_defs。 */
  columns?: GridColumnDef[];
  /** 工作簿类型 = 由哪个模板生成；写入 workbook.template（option record）。空白工作簿不传。 */
  templateRef?: RecordIdString | string;
  /** 单数据表模板的展示名；空白工作簿按当前语言命名。 */
  sheetLabel?: string;
  /** 模板包的全部数据表；不传时保持旧单表创建语义。 */
  sheets?: TemplateSheetForCreate[];
  /** 事务含模板样例 DML；用于把引擎校验失败规整成用户可读错误。 */
  includesTemplateSamples?: boolean;
  /** 可选默认仪表盘声明；spec 中的数据表位置仍使用模板稳定 key。 */
  defaultDashboard?: WorkbookTemplateDefaultDashboard;
  /** 事务含默认仪表盘；用于把引擎校验失败规整成用户可读错误。 */
  includesTemplateDashboard?: boolean;
  /** XLSX 新工作簿导入的逐行回执；与结构及业务记录进入同一原子事务。 */
  importBatch?: {
    id: string;
    receipts: ImportReceiptForCreate[];
  };
  /**
   * 工作区仍在线的 legacy 记录配额（021 清理前）。false 时新实体表不安装
   * resource_quota_guard——native quota 工作区已删除其依赖的记账表，装上的
   * 事件会让所有写入抛 "table does not exist"。缺省 true 保持旧行为；生产
   * 路径由 create() 里的 record::exists 探针显式赋值。
   */
  legacyRecordQuota?: boolean;
};

type ImportReceiptForCreate = {
  sheetKey: string;
  sheetName: string;
  rowNumber: number;
  status: "success" | "rejected";
  sampleKey?: string;
  field?: string;
  reason?: string;
  sourceCells?: string[];
};

export type TemplateSheetForCreate = {
  /** 模板包内稳定 key；仅用于实例化前解析跨数据表引用。 */
  key?: string;
  label: string;
  columns: TemplateColumnForCreate[];
  sampleRecords?: TemplateSampleRecordForCreate[];
};

export type TemplateSampleReferenceForCreate = {
  sheetKey: string;
  recordKey: string;
};

export type TemplateSampleRecordForCreate = {
  key: string;
  values: Record<string, unknown | TemplateSampleReferenceForCreate>;
};

export type TemplateColumnForCreate = GridColumnDef & {
  /** 模板包内的目标数据表 key；实例化后必须被真实表引用替代。 */
  referenceSheetKey?: string;
};

export type TemplateForCreate = {
  id: RecordIdString | string;
  defaultName?: string;
  /** 新模板包的首个数据表。 */
  sheet?: TemplateSheetForCreate;
  /** 多数据表模板包的全部数据表。 */
  sheets?: TemplateSheetForCreate[];
  /** 旧调用形状：顶层 column_defs 转换后的字段。 */
  columns?: GridColumnDef[];
  /** widget spec 中的数据表位置使用模板数据表稳定 key。 */
  defaultDashboard?: WorkbookTemplateDefaultDashboard;
};

export type CreateFromTemplateOptions = {
  /** 演示场景默认包含；用户可显式选择空台账。 */
  includeSampleData?: boolean;
  /**
   * D57-a：模板与调用方都没给名字时的本地化兜底（按创建时界面语言传入）。
   * 不传则退回中文存量文案；已有数据不迁移不改写。
   */
  untitledName?: string;
};

const DASHBOARD_VIEW_TYPES = new Set(["kpi", "table", "bar", "line", "pie", "area"]);
const DASHBOARD_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function resolveDefaultDashboard(
  dashboard: WorkbookTemplateDefaultDashboard,
  sheetByKey: Map<string, TemplateSheetForCreate & { tableName: string }>,
): WorkbookTemplateDefaultDashboard {
  if (!dashboard.title?.trim()) throw new Error(workbookCopy().dashboardTitleRequired);
  if (!DASHBOARD_SLUG.test(dashboard.slug)) throw new Error(`${workbookCopy().invalidDashboardSlug}${dashboard.slug}`);
  if (!Array.isArray(dashboard.widgets) || dashboard.widgets.length === 0) {
    throw new Error(workbookCopy().dashboardWidgetRequired);
  }

  const widgetIds = new Set<string>();
  const widgets = dashboard.widgets.map((widget, index) => {
    assertTemplateWidget(widget, index);
    if (widgetIds.has(widget.id)) throw new Error(`${workbookCopy().duplicateWidgetId}${widget.id}`);
    widgetIds.add(widget.id);

    const baseSheet = sheetByKey.get(widget.spec.baseTable);
    if (!baseSheet) throw new Error(`${workbookCopy().missingDashboardTable}${widget.spec.baseTable}`);
    const mapTable = (sheetKey: string): string => {
      const sheet = sheetByKey.get(sheetKey);
      if (!sheet) throw new Error(`${workbookCopy().missingDashboardTable}${sheetKey}`);
      return sheet.tableName;
    };
    const spec: DashboardBuilderSpec = {
      ...widget.spec,
      baseTable: baseSheet.tableName,
      sourceTables: widget.spec.sourceTables.map(mapTable),
    };
    validateDashboardWidgetFields(widget, baseSheet.columns);
    const compiled = compileDashboardWidgetQuery({
      spec,
      viewType: widget.viewType,
      display: widget.display,
    });
    const expectedContract = {
      kpi: "single_value",
      table: "table_rows",
      bar: "category_breakdown",
      pie: "category_breakdown",
      line: "time_series",
      area: "time_series",
    }[widget.viewType];
    if (compiled.resultContract !== expectedContract) {
      throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().invalidWidgetQuery}`);
    }
    return { ...widget, spec };
  });

  return {
    title: dashboard.title.trim(),
    slug: dashboard.slug,
    ...(dashboard.description?.trim() ? { description: dashboard.description.trim() } : {}),
    widgets,
  };
}

function assertTemplateWidget(widget: WorkbookTemplateDashboardWidget, index: number): void {
  if (!widget || typeof widget !== "object") throw new Error(`${workbookCopy().ordinalWidgetPrefix}${index + 1}${workbookCopy().invalidWidget}`);
  if (!widget.id?.trim()) throw new Error(`${workbookCopy().ordinalWidgetPrefix}${index + 1}${workbookCopy().widgetIdRequired}`);
  if (!widget.title?.trim()) throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().widgetTitleRequired}`);
  if (!DASHBOARD_VIEW_TYPES.has(widget.viewType)) {
    throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().invalidWidgetType}${widget.viewType}`);
  }
  if (!widget.spec || typeof widget.spec !== "object") {
    throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().widgetSpecRequired}`);
  }
  if (!Array.isArray(widget.spec.sourceTables)) {
    throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().widgetSourceRequired}`);
  }
  const grid = widget.grid;
  if (
    !grid
    || ![grid.x, grid.y, grid.w, grid.h].every((value) => Number.isInteger(value))
    || grid.x < 0
    || grid.y < 0
    || grid.w <= 0
    || grid.h <= 0
  ) {
    throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().invalidWidgetLayout}`);
  }
}

function validateDashboardWidgetFields(
  widget: WorkbookTemplateDashboardWidget,
  columns: TemplateColumnForCreate[],
): void {
  const fields = new Set(["id", "created_at", "updated_at", ...columns.map((column) => column.key)]);
  const usedFields = [
    widget.spec.metric.field,
    ...(widget.spec.dimensions ?? []).map((dimension) => dimension.field),
    ...(widget.spec.filters ?? []).map((filter) => filter.field),
    ...(widget.viewType === "table" && Array.isArray(widget.display?.columns)
      ? widget.display.columns.map((column) => (
          typeof column === "object" && column !== null && typeof (column as Record<string, unknown>).key === "string"
            ? (column as Record<string, unknown>).key as string
            : ""
        ))
      : []),
  ].filter((field): field is string => typeof field === "string");
  for (const field of usedFields) {
    if (!fields.has(field)) throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().unknownWidgetField}${field}`);
  }
  const sortField = widget.spec.sort?.field;
  if (sortField && !fields.has(sortField) && !["value", "x", "y"].includes(sortField)) {
    throw new Error(`${workbookCopy().widgetPrefix}${widget.id}${workbookCopy().unknownWidgetSortField}${sortField}`);
  }
}

/**
 * 建簿事务将创建的实体表容量需求。与 {@link buildCreateWorkbookTransaction}
 * 的 sheet 展开保持一致：缺省 sheets 时回退单表 + 默认列。
 */
function entitySheetDemands(options: CreateWorkbookOptions) {
  const requested: ReadonlyArray<{
    label?: string;
    columns: readonly unknown[];
    sampleRecords?: readonly unknown[];
  }> = options.sheets?.length
    ? options.sheets
    : [{ columns: options.columns?.length ? options.columns : [defaultBlankColumn()] }];
  return requested.map((sheet) => ({
    label: sheet.label ?? "",
    businessFields: sheet.columns.length,
    initialRecords: sheet.sampleRecords?.length ?? 0,
  }));
}

export function buildCreateWorkbookTransaction(
  name: string,
  options: CreateWorkbookOptions = {},
  generateKey: () => string = randomKey,
): { sql: string; bindings: Record<string, unknown>; workbookId: RecordIdString } {
  const wbKey = generateKey();
  const wbId = `workbook:${wbKey}`;
  const requestedSheets: TemplateSheetForCreate[] = options.sheets?.length
    ? options.sheets
    : [{
        label: options.sheetLabel?.trim() || editorRuntime().defaultSheet(1),
        columns: options.columns?.length ? options.columns : [defaultBlankColumn()],
      }];
  const createdSheets = requestedSheets.map((sheet, index) => {
    const sheetKey = generateKey();
    return {
      ...sheet,
      id: `sheet:${sheetKey}`,
      tableName: requestedSheets.length === 1
        ? entityTableNameForWorkbook(wbKey)
        : `ent_${wbKey}_${sheetKey}`,
      index,
    };
  });

  const sheetByKey = new Map<string, (typeof createdSheets)[number]>();
  for (const sheet of createdSheets) {
    if (!sheet.key) continue;
    if (sheetByKey.has(sheet.key)) {
      throw new Error(`${workbookCopy().duplicateTemplateSheet}${sheet.key}`);
    }
    sheetByKey.set(sheet.key, sheet);
  }
  const resolvedSheets = createdSheets.map((sheet) => ({
    ...sheet,
    columns: sheet.columns.map((column) => {
      if (!column.referenceSheetKey) return column;
      if (column.fieldType !== "reference") {
        throw new Error(`${workbookCopy().fieldPrefix}${column.label}${workbookCopy().nonReferenceTarget}`);
      }
      const target = sheetByKey.get(column.referenceSheetKey);
      if (!target) throw new Error(`${workbookCopy().missingReferenceTable}${column.referenceSheetKey}`);
      const { referenceSheetKey: _templateOnlyKey, ...runtimeColumn } = column;
      return {
        ...runtimeColumn,
        referenceTable: target.tableName,
        referenceSheetId: target.id as RecordIdString,
      };
    }),
  }));

  const sampleIds = new Map<string, string>();
  const samples: Array<{
    sheet: (typeof resolvedSheets)[number];
    sample: TemplateSampleRecordForCreate;
    recordId: string;
  }> = [];
  for (const sheet of resolvedSheets) {
    for (const sample of sheet.sampleRecords ?? []) {
      const lookupKey = `${sheet.key}\u0000${sample.key}`;
      if (sampleIds.has(lookupKey)) {
        throw new Error(`${workbookCopy().duplicateSampleKey}${sheet.key}/${sample.key}`);
      }
      const recordId = `${sheet.tableName}:${generateKey()}`;
      sampleIds.set(lookupKey, recordId);
      samples.push({ sheet, sample, recordId });
    }
  }

  function resolveSampleValue(value: unknown, column?: TemplateColumnForCreate): unknown {
    if (Array.isArray(value)) return value.map((item) => resolveSampleValue(item, column));
    if (typeof value === "object" && value !== null) {
      const candidate = value as Partial<TemplateSampleReferenceForCreate>;
      if (typeof candidate.sheetKey !== "string" || typeof candidate.recordKey !== "string") return value;
      const recordId = sampleIds.get(`${candidate.sheetKey}\u0000${candidate.recordKey}`);
      if (!recordId) {
        throw new Error(`${workbookCopy().invalidSampleReference}${candidate.sheetKey}/${candidate.recordKey}`);
      }
      return toRecordId(recordId);
    }
    // 模板行经 JSON 边界（读回降级、外部导入等）后，datetime 等强类型样例值退化
    // 为 ISO 字符串——按列 field_type 还原，与 xlsx/csv 导入走同一套强转语义。
    // reference 列已由上面的引用解析处理（字符串 RecordId 引擎自然收），跳过强转。
    return column && column.fieldType !== "reference"
      ? coerceGridFieldValue(value, column)
      : value;
  }

  const resolvedDashboard = options.defaultDashboard
    ? resolveDefaultDashboard(options.defaultDashboard, sheetByKey)
    : undefined;
  const dashboardId = resolvedDashboard ? `dashboard_page:${generateKey()}` : undefined;

  const sampleSql = samples.length ? `FOR $sample IN $sampleRecords {
  LET $target = $sample.target;
  CREATE $target CONTENT $sample.content RETURN NONE;
};` : "";

  const importReceiptSql = options.importBatch?.receipts?.length ? `FOR $receipt IN $importReceipts {
INSERT INTO import_batch_row {
  batch: $receipt.batch,
  sheet_name: $receipt.sheet_name,
  source_row_number: $receipt.source_row_number,
  status: $receipt.status,
  target_record: $receipt.target_record,
  target_updated_at: IF $receipt.status = "success" { time::now() } ELSE { NONE },
  field: $receipt.field,
  reason: $receipt.reason,
  source_cells: $receipt.source_cells
} ON DUPLICATE KEY UPDATE
  status = $receipt.status,
  target_record = $receipt.target_record,
  target_updated_at = IF $receipt.status = "success" { time::now() } ELSE { NONE },
  field = $receipt.field,
  reason = $receipt.reason,
  source_cells = $receipt.source_cells,
  updated_at = time::now();
};` : "";

  const sheetSql = resolvedSheets.map((sheet) => {
    const fieldDdl = sheet.columns
      .map((column) => {
        const fieldSchema = buildSurrealFieldSchema(column, sheet.columns);
        return `DEFINE FIELD IF NOT EXISTS ${fieldSchema.fieldName} ON TABLE ${sheet.tableName} ${fieldSchema.definition};`;
      })
      .join("\n");
    const bindingSuffix = createdSheets.length === 1 ? "" : String(sheet.index);
    const labelBinding = createdSheets.length === 1 ? "$label" : `$sheetLabel${bindingSuffix}`;
    const tableBinding = createdSheets.length === 1 ? "$tableName" : `$sheetTableName${bindingSuffix}`;
    const columnsBinding = createdSheets.length === 1 ? "$columnDefs" : `$sheetColumnDefs${bindingSuffix}`;
    const templateKeyBinding = createdSheets.length === 1 ? "$sheetTemplateKey" : `$sheetTemplateKey${bindingSuffix}`;
    const templateKeyClause = sheet.key ? `, template_sheet_key: ${templateKeyBinding}` : "";
    return `DEFINE TABLE IF NOT EXISTS ${sheet.tableName} SCHEMALESS CHANGEFEED 7d
  ${buildEntityTableMemberPermissions(sheet.tableName)};
DEFINE FIELD IF NOT EXISTS created_at ON TABLE ${sheet.tableName} TYPE datetime VALUE time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE ${sheet.tableName} TYPE datetime VALUE time::now();
${fieldDdl}
${options.legacyRecordQuota === false ? "" : buildRecordQuotaGuardSurql({ tableName: sheet.tableName, sheetId: toRecordId(sheet.id) })}
DEFINE EVENT OVERWRITE record_activity ON TABLE ${sheet.tableName} WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE" THEN { LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" }; LET $rec = IF $event = "DELETE" { $before } ELSE { $after }; CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id }; };
CREATE ${sheet.id} CONTENT { workbook: ${wbId}, label: ${labelBinding}, table_name: ${tableBinding}, column_defs: ${columnsBinding}${templateKeyClause} };`;
  }).join("\n");

  // 模板引用也走 SDK RecordId binding；数据行中的标识不成为事务语句。
  // 无引用时省略该字段 = 空白工作簿。
  const templateClause = options.templateRef ? ", template: $templateRef" : "";
  const dashboardSql = resolvedDashboard && dashboardId
    ? `CREATE ${dashboardId} CONTENT { workbook: ${wbId}, title: $dashboardTitle, slug: $dashboardSlug, widgets: $dashboardWidgets${resolvedDashboard.description ? ", description: $dashboardDescription" : ""} };`
    : "";
  const importBatchSql = options.importBatch
    ? `UPDATE import_batch SET workbook = ${wbId}, updated_at = time::now() WHERE id = $importBatchWorkbook;`
    : "";
  const importBatchSheetSql = options.importBatch
    ? resolvedSheets.map((sheet) =>
      `UPDATE import_batch_sheet SET target_sheet = ${sheet.id}, updated_at = time::now() WHERE batch = $importBatchWorkbook AND sheet_name = $importBatchSheetName${sheet.index};`
    ).join("\n")
    : "";

  const sql = `BEGIN TRANSACTION;
CREATE ${wbId} CONTENT { name: $name, last_opened_sheet: ${createdSheets[0]!.id}${templateClause} };
${sheetSql}
${sampleSql}
${importBatchSql}
${importBatchSheetSql}
${importReceiptSql}
${dashboardSql}
COMMIT TRANSACTION;`;

  const bindings: Record<string, unknown> = { name };
  if (options.templateRef) bindings.templateRef = toRecordId(String(options.templateRef));
  if (options.importBatch) {
    bindings.importBatchWorkbook = toRecordId(options.importBatch.id);
    for (const sheet of resolvedSheets) {
      bindings[`importBatchSheetName${sheet.index}`] = sheet.label;
    }
  }
  for (const sheet of resolvedSheets) {
    const suffix = createdSheets.length === 1 ? "" : String(sheet.index);
    bindings[createdSheets.length === 1 ? "label" : `sheetLabel${suffix}`] = sheet.label.trim() || editorRuntime().defaultSheet(sheet.index + 1);
    bindings[createdSheets.length === 1 ? "tableName" : `sheetTableName${suffix}`] = sheet.tableName;
    bindings[createdSheets.length === 1 ? "columnDefs" : `sheetColumnDefs${suffix}`] = sheet.columns.map(gridColumnToStoredDef);
    if (sheet.key) {
      bindings[createdSheets.length === 1 ? "sheetTemplateKey" : `sheetTemplateKey${suffix}`] = sheet.key;
    }
  }
  if (samples.length) bindings.sampleRecords = samples.map(({ sheet, sample, recordId }) => {
    const columnByKey = new Map(sheet.columns.map((column) => [column.key, column]));
    return { target: toRecordId(recordId), content: Object.fromEntries(
      Object.entries(sample.values).flatMap(([field, value]) => {
        const column = columnByKey.get(field);
        return column?.fieldType === "formula" ? [] : [[field, resolveSampleValue(value, column)]];
      }),
    ) };
  });
  if (options.importBatch?.receipts?.length) bindings.importReceipts = options.importBatch.receipts.map((receipt) => {
    const targetRecord = receipt.sampleKey
      ? sampleIds.get(`${receipt.sheetKey}\u0000${receipt.sampleKey}`)
      : undefined;
    if (receipt.status === "success" && !targetRecord) {
      throw new Error(`${workbookCopy().invalidImportedRecord}${receipt.sheetName}/${receipt.rowNumber}`);
    }
    return {
      batch: toRecordId(options.importBatch!.id),
      sheet_name: receipt.sheetName,
      source_row_number: receipt.rowNumber,
      status: receipt.status,
      target_record: targetRecord ? toRecordId(targetRecord) : undefined,
      field: receipt.field,
      reason: receipt.reason,
      source_cells: receipt.sourceCells,
    };
  });
  if (resolvedDashboard) {
    bindings.dashboardTitle = resolvedDashboard.title;
    bindings.dashboardSlug = resolvedDashboard.slug;
    bindings.dashboardWidgets = resolvedDashboard.widgets;
    if (resolvedDashboard.description) bindings.dashboardDescription = resolvedDashboard.description;
  }

  return {
    sql,
    bindings,
    workbookId: wbId as RecordIdString,
  };
}

/**
 * 直连 `workbook` 表的工作簿导航 store（纯逻辑工厂；runes 镜像在 workbooks.svelte.ts）。
 *
 * 读：`SELECT * FROM workbook ORDER BY updated_at DESC`——跨 workspace 隔离由 db 边界保证，
 *     行级权限由表 PERMISSIONS 兜底，查询不带任何鉴权过滤。
 * 写：create / rename 走 createRecord / updateRecord——DDL/写权限由 access 类型卡死，
 *     participant 触发的权限错误经 {@link describeWriteError} 翻成界面提示。
 */
export function createWorkbooksStore(deps: WorkbooksDeps, list = createWorkbookList(deps)) {
  const { state, load, emit, trackIssueScope, clearImportError } = list;
  // Keep the same attempt across wizard reopen on this authenticated workspace connection.
  const csvPending = new WeakMap<SurrealConn, CsvImportCheck>();
  const csvRunning = new WeakSet<SurrealConn>();

  function rememberWorkbook(workbook: WorkbookRow): WorkbookRow {
    state.workbooks = [workbook, ...state.workbooks.filter(({ id }) => id !== workbook.id)];
    emit();
    return workbook;
  }

  /**
   * 探测本工作区 legacy 记录配额是否仍在线。021 清理后记账表被移除，事件
   * 引用缺失表会导致所有写入抛错；`record::exists` 是点查，不命中表定义
   * 检查，表不存在时返回 false 而不抛错。探测失败按在线处理：装配的硬化
   * 事件在表缺失时自动失效，安全方向偏向保守。
   */
  async function detectLegacyRecordQuota(conn: Pick<SurrealConn, "query">): Promise<boolean> {
    try {
      const result = await conn.query<boolean>(
        "RETURN record::exists(workspace_resource_quota:current);",
      );
      // query 契约（surreal.ts）：collect()[0] 是首个语句的结果——SELECT 是
      // 行数组，RETURN 标量是标量本身。旧代码无条件解构，RETURN 标量形状
      // 下解构布尔抛 TypeError 落进 catch 恒 true，native 工作区（021 清理
      // 后记账表已删）建表也因此误装 legacy resource_quota_guard。两种形状
      // 都收敛为布尔：仅当记账行确认存在（legacy 配额仍在线）才装 guard；
      // 表在行缺（guard 会打断写入）与表已删（native 收口）都跳过。
      const exists = Array.isArray(result) ? result[0] : result;
      return exists === true;
    } catch {
      return true;
    }
  }

  /**
   * 建工作簿 = 一次事务内建全部实体表（DDL）+ workbook + 全部 sheet，整体原子
   * （{@link buildCreateWorkbookTransaction}）。新工作簿打开即可用，不会出现
   * 「workbook 已建但无 sheet / sheet 指向不存在表」的中间态。
   * DDL/写权限由 access 类型卡死，participant 触发的权限错误翻成界面提示。
   */
  function importCheck(original: SurrealConn, id: string) {
    let pending: Promise<WorkbookRow | null> | undefined;
    return () => pending ??= checkImportCommit(async () => {
      if (deps.getConn() !== original || original.status !== "connected") return null;
      const [row] = await original.query<Record<string, unknown>>("SELECT * FROM $wb", { wb: toRecordId(id) });
      // 原工作簿与所有导入记录同一事务提交；原 ID 存在即可证实这一轮提交。
      if (!row?.id || !recordIdentityEquals(row.id, id) || deps.getConn() !== original) return null;
      state.importError = null;
      state.writeIssue = null;
      return rememberWorkbook(recordToWorkbook(row));
    }, deps.importReadbackDelays).finally(() => { pending = undefined; });
  }

  async function create(
    name: string,
    options: CreateWorkbookOptions,
    errorScope: "error" | "importError" = "error",
    onChecking?: (check: () => Promise<WorkbookRow | null>) => void,
    beforeWrite?: (id: RecordIdString) => void,
  ): Promise<WorkbookRow | null> {
    trackIssueScope();
    state[errorScope] = null;
    state.writeIssue = null;
    emit();
    try {
      const attempt = deps.getConn();
      // 先探测配额模式，再一次性构造事务；本地校验失败不写库。
      const legacyRecordQuota = await detectLegacyRecordQuota(attempt);
      const transaction = buildCreateWorkbookTransaction(name, { ...options, legacyRecordQuota }, deps.generateKey);
      const workbookId = transaction.workbookId;
      const { sql, bindings } = transaction;
      const demand = entitySheetDemands(options);
      // 预检只做友好提示；不可判定时始终由引擎原子执法。
      if (deps.getWorkspaceQuotaView) {
        try {
          const view = await deps.getWorkspaceQuotaView();
          if (view && "resources" in view) {
            const verdict = evaluateEntityCapacity(computeEntityCapacityNeed(demand), view.resources, "ent_probe");
            if (verdict.kind === "insufficient") {
              notifyCapacityGaps(verdict.gaps);
              state[errorScope] = describeCapacityGaps(verdict.gaps);
              state.writeIssue = issueFromCapacity(verdict.gaps);
              emit();
              return null;
            }
          }
        } catch { /* 配额读数不可用 → 引擎兜底 */ }
      }
      const write = async (): Promise<WorkbookRow | null> => {
        let submitted = false;
        try {
          assertWorkspaceConnectionWritable(attempt);
          beforeWrite?.(workbookId);
          submitted = true;
          await attempt.query(sql, bindings);
        } catch (err) {
          if (errorScope !== "importError" || !submitted || !(isImportWriteUnconfirmed(err) || isWriteOutcomeUnconfirmed(err))) throw err;
          // 回包丢失时保留 LIVE 暂停，直到原事务被核实或只读核对超时。
          // 否则重连先订阅，迟来的 COMMIT 仍可能把这个标签页冲掉。
          const check = importCheck(attempt, workbookId);
          state.writeIssue = { code: "checking" };
          emit();
          onChecking?.(check);
          const confirmed = await check();
          if (confirmed) return confirmed;
          state.importError = workbookCopy().importUnconfirmed;
          state.writeIssue = { code: "unconfirmed" };
          emit();
          if (!onChecking) throw new ImportWriteUnconfirmed(state.importError);
          return null;
        }
        const templateRef = options.templateRef ? (String(options.templateRef) as RecordIdString) : undefined;
        return rememberWorkbook({ id: workbookId, name, templateRef });
      };
      return await (demand.reduce((n, sheet) => n + sheet.initialRecords, 0) >= BULK_WRITE_MIN_ROWS
        ? withBulkWrites(attempt, write) : write());
    } catch (err) {
      if (err instanceof ImportWriteUnconfirmed) throw err;
      state.writeIssue = issueFromWriteCause(err, "structure", { kind: "workspace_admin" });
      if (extractNativeQuotaError(err)) {
        const failure = mapQuotaFailure(err, { kind: "workspace_admin" });
        state[errorScope] = failure.kind === "exceeded"
          ? quotaExceededMessage(failure.violations)
          : writeIssueText(state.writeIssue, currentLocale.current);
        emit();
        return null;
      }
      const message = isWritePermissionError(err) ? describeWriteError(err)
        : errorScope === "importError" ? writeIssueText(state.writeIssue, currentLocale.current)
        : err instanceof Error && err.message === "bulk-live-not-quiet" ? workbookCopy().bulkConnectionBusy : describeWriteError(err);
      const isInfraFailure = /processing event|does not exist|quota/i.test(err instanceof Error ? err.message : String(err));
      state[errorScope] = options.includesTemplateDashboard && !isWritePermissionError(err) && !isInfraFailure
        ? `${workbookCopy().dashboardCreateFailed}${message}`
        : options.includesTemplateSamples && !isWritePermissionError(err) && !isInfraFailure
          ? `${workbookCopy().sampleCreateFailed}${message}`
          : message;
      emit();
      return null;
    }
  }

  /** 空白工作簿：无模板引用 = 无类型（合法常态，卡片显示「空白工作簿」）。 */
  function createBlank(name: string, nameColumnLabel = defaultBlankColumn().label): Promise<WorkbookRow | null> {
    return create(name, { columns: [{ ...defaultBlankColumn(), label: nameColumnLabel }] });
  }

  async function importCsvWorkbook(
    input: CsvWorkbookImportInput,
  ): Promise<CsvWorkbookImportResult | null> {
    trackIssueScope();
    state.importError = null;
    state.writeIssue = null;
    const workbookName = input.workbookName.trim();
    if (!workbookName) {
      state.importError = workbookCopy().workbookNameRequired;
      state.writeIssue = { code: "schema" };
      emit();
      return null;
    }
    const fields = input.fields.map((field) => ({
      ...field,
      label: field.label.trim(),
    }));
    if (fields.some((field) => !field.label)) {
      state.importError = workbookCopy().fieldLabelRequired;
      state.writeIssue = { code: "schema" };
      emit();
      return null;
    }

    let conn: SurrealConn;
    try { conn = deps.getConn(); }
    catch {
      state.importError = workbookCopy().bulkConnectionBusy;
      state.writeIssue = { code: "preflight-connection" };
      emit();
      return null;
    }
    if (csvRunning.has(conn)) return null;
    const receipts = deps.csvCommitStore?.();
    let outstanding = csvPending.get(conn);
    const stored = receipts?.read();
    if (!outstanding && stored) {
      const { workbookId, ...counts } = stored;
      const verify = importCheck(conn, workbookId);
      outstanding = async () => {
        const workbook = await verify();
        if (!workbook) return null;
        csvPending.delete(conn);
        receipts?.clear(workbookId);
        return { workbook, ...counts, fields: [] };
      };
      csvPending.set(conn, outstanding);
    }
    if (outstanding) {
      state.writeIssue = { code: "checking" };
      emit();
      input.onChecking?.(outstanding);
      const recovered = await outstanding();
      if (!recovered) { state.writeIssue = { code: "unconfirmed" }; emit(); }
      return recovered;
    }
    csvRunning.add(conn);
    let marker: CsvCommitMarker | undefined;
    try {
      const converted = convertCsvImportRows(input.rows, fields);
      const counts = { importedCount: converted.records.length, skippedCount: converted.skipped.length, fieldCount: fields.length };
      const withCounts = (workbook: WorkbookRow): CsvWorkbookImportResult => ({
        workbook,
        importedCount: counts.importedCount,
        skippedCount: counts.skippedCount,
        fields: fields.map(({ label, fieldType }) => ({ label, fieldType })),
      });
      const workbook = await create(workbookName, {
        sheets: [{
          label: input.sheetLabel.trim() || workbookName,
          columns: fields.map((field) => ({
            key: field.key, label: field.label, fieldType: field.fieldType,
            dateFormat: csvImportDateFormat(field, input.rows),
          })),
          sampleRecords: converted.records.map((values, index) => ({ key: `csv-row-${index + 1}`, values })),
        }],
      }, "importError", (check) => {
        const checkCsv: CsvImportCheck = async () => {
          const recovered = await check();
          if (recovered) {
            csvPending.delete(conn);
            if (marker) receipts?.clear(marker.workbookId);
          }
          return recovered ? withCounts(recovered) : null;
        };
        csvPending.set(conn, checkCsv);
        input.onChecking?.(checkCsv);
      }, (workbookId) => {
        marker = { workbookId, ...counts };
        receipts?.write(marker);
      });
      if (workbook) csvPending.delete(conn);
      return workbook ? withCounts(workbook) : null;
    } finally {
      if (!csvPending.has(conn) && marker) receipts?.clear(marker.workbookId);
      csvRunning.delete(conn);
    }
  }

  async function importXlsxWorkbook(
    input: XlsxWorkbookImportInput,
  ): Promise<XlsxWorkbookImportResult | null> {
    trackIssueScope();
    state.importError = null;
    state.writeIssue = null;
    const workbookName = input.workbookName.trim();
    if (!workbookName) {
      state.importError = workbookCopy().workbookNameRequired;
      state.writeIssue = { code: "schema" };
      emit();
      return null;
    }
    const sheets = input.sheets.filter((sheet) => sheet.status === "ready");
    if (!sheets.length) {
      state.importError = workbookCopy().importSheetRequired;
      state.writeIssue = { code: "schema" };
      emit();
      return null;
    }

    const convertedSheets = sheets.map((sheet, sheetIndex) => {
      const fields = sheet.fields.map((field) => ({ ...field, label: field.label.trim() }));
      const convertedRows = sheet.rows.map((sourceCells, rowIndex) => {
        const rowNumber = rowIndex + 2;
        const converted = convertCsvImportRows([sourceCells], fields);
        const record = converted.records[0];
        return record
          ? { rowNumber, sourceCells, record }
          : {
              rowNumber,
              sourceCells,
              reason: converted.skipped[0]?.reason ?? workbookCopy().recordConversionFailed,
            };
      });
      const accepted = convertedRows.filter((row): row is typeof row & { record: Record<string, unknown> } => "record" in row);
      const rejected = convertedRows.filter((row): row is typeof row & { reason: string } => "reason" in row);
      const converted = {
        records: accepted.map((row) => row.record),
        skipped: rejected.map((row) => ({ rowNumber: row.rowNumber, reason: row.reason })),
      };
      return {
        sheet,
        fields,
        converted,
        receipts: convertedRows.map((row) => "record" in row
          ? {
              sheetKey: `xlsx_${sheetIndex + 1}`,
              sheetName: sheet.name,
              rowNumber: row.rowNumber,
              status: "success" as const,
              sampleKey: `xlsx-row-${row.rowNumber}`,
            }
          : {
              sheetKey: `xlsx_${sheetIndex + 1}`,
              sheetName: sheet.name,
              rowNumber: row.rowNumber,
              status: "rejected" as const,
              field: workbookCopy().wholeRecord,
              reason: row.reason,
              sourceCells: [...row.sourceCells],
            }),
        create: {
          key: `xlsx_${sheetIndex + 1}`,
          label: sheet.name,
          columns: fields.map((field) => ({
            key: field.key,
            label: field.label,
            fieldType: field.fieldType,
            dateFormat: csvImportDateFormat(field, sheet.rows),
          })),
          sampleRecords: accepted.map((row) => ({ key: `xlsx-row-${row.rowNumber}`, values: row.record })),
        } satisfies TemplateSheetForCreate,
      };
    });
    if (convertedSheets.some(({ fields }) => fields.some((field) => !field.label))) {
      state.importError = workbookCopy().fieldLabelRequired;
      state.writeIssue = { code: "schema" };
      emit();
      return null;
    }

    const workbook = await create(workbookName, {
      sheets: convertedSheets.map(({ create }) => create),
      ...(input.batch ? {
        importBatch: {
          id: input.batch.id,
          receipts: convertedSheets.flatMap(({ receipts }) => receipts),
        },
      } : {}),
    }, "importError");
    if (!workbook) return null;
    return {
      workbook,
      sheets: convertedSheets.map(({ sheet, converted }) => ({
        sheetName: sheet.name,
        importedCount: converted.records.length,
        skippedCount: converted.skipped.length,
        ...(converted.skipped.length ? {
          rejected: converted.skipped.map((failure) => ({
            rowNumber: failure.rowNumber,
            field: workbookCopy().wholeRecord,
            reason: failure.reason,
            sourceCells: [...sheet.rows[failure.rowNumber - 2]!],
          })),
        } : {}),
      })),
    };
  }

  /**
   * 从业务模板新建：工作簿带上 template 引用（= 类型），各实体表按对应 column_defs 建列。
   * 模板的展示元数据（icon / accent / label）不落到 workbook 上，卡片渲染时按
   * templateRef 向模板 store 解析——类型语义只有一份真相，在模板数据里。
   */
  function createFromTemplate(
    template: TemplateForCreate,
    name?: string,
    options: CreateFromTemplateOptions = {},
  ): Promise<WorkbookRow | null> {
    const finalName = (name?.trim() || template.defaultName?.trim() || options.untitledName?.trim() || workbookCopy().untitled);
    const sheets: TemplateSheetForCreate[] | undefined = options.includeSampleData === false
      ? template.sheets?.map(({ sampleRecords: _sampleRecords, ...sheet }) => sheet)
      : template.sheets;
    const includesTemplateSamples = sheets?.some((sheet) => (sheet.sampleRecords?.length ?? 0) > 0) ?? false;
    return create(finalName, {
      templateRef: template.id,
      sheets,
      includesTemplateSamples,
      columns: template.sheet?.columns ?? template.columns,
      sheetLabel: template.sheet?.label,
      defaultDashboard: template.defaultDashboard,
      includesTemplateDashboard: template.defaultDashboard !== undefined,
    });
  }

  async function rename(id: RecordIdString | string, name: string): Promise<boolean> {
    trackIssueScope();
    state.error = null;
    state.writeIssue = null;
    try {
      await deps.getConn().updateRecord(String(id), { name });
      state.workbooks = state.workbooks.map((wb) => (wb.id === id ? { ...wb, name } : wb));
      emit();
      return true;
    } catch (err) {
      state.writeIssue = issueFromWriteCause(err, "structure");
      state.error = writeIssueText(state.writeIssue, currentLocale.current);
      emit();
      return false;
    }
  }

  async function listTrash(): Promise<WorkbookRow[]> {
    try {
      const rows = await deps.getConn().query<Record<string, unknown>>("SELECT * FROM workbook WHERE lifecycle = 'trash' ORDER BY updated_at DESC");
      state.trashWorkbooks = rows.map(recordToWorkbook);
      emit();
      return state.trashWorkbooks;
    } catch (err) {
      state.error = describeWriteError(err);
      emit();
      return [];
    }
  }

  async function trash(id: RecordIdString | string): Promise<boolean> {
    trackIssueScope();
    state.error = null;
    state.writeIssue = null;
    try {
      const conn = deps.getConn();
      const [current] = await conn.query<{ lifecycle_revision?: number; lifecycle?: string }>("SELECT lifecycle_revision, lifecycle FROM $id LIMIT 1", { id: toRecordId(id) });
      if (!current || (current.lifecycle ?? "active") === "trash") return false;
      const revision = typeof current.lifecycle_revision === "number" ? current.lifecycle_revision : 0;
      const operationId = crypto.randomUUID();
      const fingerprint = `${String(id)}:${revision}`;
      const [updated] = await conn.query<Record<string, unknown>>(`UPDATE $id SET
        lifecycle = 'trash', deleted_at = time::now(), deleted_by = fn::current_user(),
        trash_expires_at = time::now() + 30d, trash_operation_id = $operationId,
        trash_fingerprint = $fingerprint, lifecycle_revision = lifecycle_revision + 1
        WHERE (lifecycle = NONE OR lifecycle = 'active')
          AND (lifecycle_revision = $revision OR (lifecycle_revision = NONE AND $revision = 0))
        RETURN AFTER`, { id: toRecordId(id), operationId, fingerprint, revision });
      if (!updated) return false;
      state.workbooks = state.workbooks.filter((workbook) => !recordIdentityEquals(workbook.id, id));
      emit();
      return true;
    } catch (err) {
      state.writeIssue = issueFromWriteCause(err, "structure", { kind: "workspace_admin" });
      state.error = describeWriteError(err);
      emit();
      return false;
    }
  }

  async function restore(id: RecordIdString | string): Promise<boolean> {
    trackIssueScope();
    state.error = null;
    state.writeIssue = null;
    try {
      const conn = deps.getConn();
      const [current] = await conn.query<{ lifecycle_revision?: number; lifecycle?: string }>("SELECT lifecycle_revision, lifecycle FROM $id LIMIT 1", { id: toRecordId(id) });
      if (!current || current.lifecycle !== "trash") return false;
      const revision = typeof current.lifecycle_revision === "number" ? current.lifecycle_revision : 0;
      const operationId = crypto.randomUUID();
      const fingerprint = `${String(id)}:${revision}`;
      const [updated] = await conn.query<Record<string, unknown>>(`UPDATE $id SET
        lifecycle = 'active', deleted_at = NONE, deleted_by = NONE, trash_expires_at = NONE,
        trash_operation_id = $operationId, trash_fingerprint = $fingerprint,
        lifecycle_revision = lifecycle_revision + 1
        WHERE lifecycle = 'trash'
          AND (lifecycle_revision = $revision OR (lifecycle_revision = NONE AND $revision = 0))
        RETURN AFTER`, { id: toRecordId(id), operationId, fingerprint, revision });
      if (!updated) return false;
      const workbook = recordToWorkbook(updated);
      state.trashWorkbooks = state.trashWorkbooks.filter((item) => !recordIdentityEquals(item.id, id));
      state.workbooks = [workbook, ...state.workbooks.filter((item) => !recordIdentityEquals(item.id, id))];
      emit();
      return true;
    } catch (err) {
      state.writeIssue = issueFromWriteCause(err, "structure", { kind: "workspace_admin" });
      state.error = describeWriteError(err);
      emit();
      return false;
    }
  }

  return {
    get loading(): boolean { return state.loading; },
    get error(): string | null { return state.error; },
    get importError(): string | null { return state.importError; },
    get writeIssue() { return state.writeIssue; },
    get workbooks(): WorkbookRow[] { return state.workbooks; },
    get trashWorkbooks(): WorkbookRow[] { return state.trashWorkbooks; },
    load,
    clearImportError,
    createBlank,
    importCsvWorkbook,
    importXlsxWorkbook,
    createFromTemplate,
    rename,
    listTrash,
    trash,
    restore,
  };
}
