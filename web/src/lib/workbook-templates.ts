import { workbookRead } from "./i18n/workbook-read";
import { editorRuntime } from "./i18n/editor-runtime";
import { storedColumnToDTO, type StoredGridFieldDef } from "@surreal-ck/shared/field-schema";
import { CALENDAR_DATE_FORMAT, DEFAULT_DATE_FORMAT } from "@surreal-ck/shared/date-format";
import type {
  GridColumnDef,
  RecordIdString,
  WorkbookTemplate,
  WorkbookTemplateDefaultDashboard,
  WorkbookTemplateFieldDef,
  WorkbookTemplateQuickTask,
  WorkbookTemplateQuickTaskRisk,
  WorkbookTemplateCheckRules,
  WorkbookTemplateSampleRecord,
  WorkbookTemplateSheet,
} from "@surreal-ck/shared/dto";
import type { SurrealConn } from "./surreal";
import type { TemplateSheetForCreate } from "./workbooks";
import { parseTemplateCheckRules, serializeTemplateCheckRules } from "./template-check-rules";

/**
 * 工作簿「类型」= 业务模板的产物。模板是 workspace 内 `workbook_template` 表的数据行，
 * 前端直连读它拿展示元数据（icon / accent / label）与列定义。底层不枚举行业类型，
 * 新增类型 = 多一行数据；跨 workspace 隔离靠 db 边界，查询不带鉴权过滤（PERMISSIONS 兜底）。
 */
export type WorkbookTemplatesState = {
  loading: boolean;
  error: string | null;
  templates: WorkbookTemplate[];
};

export type WorkbookTemplatesSnapshot = WorkbookTemplatesState;

export type WorkbookTemplatesDeps = {
  getConn: () => SurrealConn;
  onChange?: (snapshot: WorkbookTemplatesSnapshot) => void;
};
function recordToTemplateSheet(value: unknown): WorkbookTemplateSheet | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.key !== "string" || typeof rec.label !== "string") return null;

  const sampleRecords = Array.isArray(rec.sample_records)
    ? (rec.sample_records as WorkbookTemplateSampleRecord[])
    : undefined;
  return {
    key: rec.key,
    label: rec.label,
    columnDefs: Array.isArray(rec.column_defs)
      ? (rec.column_defs as WorkbookTemplateFieldDef[])
      : [],
    ...(sampleRecords ? { sampleRecords } : {}),
  };
}

function recordToDefaultDashboard(value: unknown): WorkbookTemplateDefaultDashboard | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.title !== "string"
    || typeof rec.slug !== "string"
    || !Array.isArray(rec.widgets)
  ) return undefined;
  return {
    title: rec.title,
    slug: rec.slug,
    ...(typeof rec.description === "string" ? { description: rec.description } : {}),
    widgets: rec.widgets as WorkbookTemplateDefaultDashboard["widgets"],
  };
}

function recordToQuickTask(value: unknown): WorkbookTemplateQuickTask | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.key !== "string"
    || typeof rec.label !== "string"
    || typeof rec.task_text !== "string"
    || (rec.risk !== "query" && rec.risk !== "write" && rec.risk !== "ddl")
  ) return null;
  return {
    key: rec.key,
    label: rec.label,
    taskText: rec.task_text,
    sheetKeys: Array.isArray(rec.sheet_keys)
      ? rec.sheet_keys.filter((key): key is string => typeof key === "string")
      : [],
    risk: rec.risk as WorkbookTemplateQuickTaskRisk,
  };
}

function recordToRowAnalysis(value: unknown): WorkbookTemplate["rowAnalysis"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  if (typeof rec.background !== "string" || rec.background.trim() === "") return undefined;
  const fieldSemantics = Array.isArray(rec.field_semantics)
    ? rec.field_semantics.flatMap((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const field = item as Record<string, unknown>;
        return typeof field.field_key === "string" && typeof field.meaning === "string"
          ? [{ fieldKey: field.field_key, meaning: field.meaning }]
          : [];
      })
    : [];
  const stringList = (input: unknown): string[] => Array.isArray(input)
    ? input.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  return {
    background: rec.background,
    fieldSemantics,
    reviewPoints: stringList(rec.review_points),
    outputGuidance: stringList(rec.output_guidance),
  };
}

/** 把 `workbook_template` 记录裁成展示用 {@link WorkbookTemplate}（snake_case → camelCase）。 */
export function recordToTemplate(rec: Record<string, unknown>): WorkbookTemplate {
  const rawDefs = Array.isArray(rec.column_defs) ? (rec.column_defs as StoredGridFieldDef[]) : [];
  const sheets = Array.isArray(rec.sheet_defs)
    ? rec.sheet_defs.map(recordToTemplateSheet).filter((sheet): sheet is WorkbookTemplateSheet => sheet !== null)
    : [];
  const defaultDashboard = recordToDefaultDashboard(rec.default_dashboard);
  const quickTasks = Array.isArray(rec.quick_tasks)
    ? rec.quick_tasks.map(recordToQuickTask).filter((task): task is WorkbookTemplateQuickTask => task !== null)
    : [];
  const rowAnalysis = recordToRowAnalysis(rec.row_analysis);
  let checkRules: WorkbookTemplateCheckRules | undefined;
  try {
    checkRules = parseTemplateCheckRules(rec.check_rules, sheets);
  } catch {
    checkRules = undefined;
  }
  return {
    id: String(rec.id) as RecordIdString,
    key: typeof rec.key === "string" ? rec.key : "",
    label: typeof rec.label === "string" ? rec.label : "",
    labelEn: typeof rec.label_en === "string" ? rec.label_en : undefined,
    description: typeof rec.description === "string" ? rec.description : undefined,
    descriptionEn: typeof rec.description_en === "string" ? rec.description_en : undefined,
    icon: typeof rec.icon === "string" ? rec.icon : undefined,
    accent: typeof rec.accent === "string" ? rec.accent : undefined,
    defaultName: typeof rec.default_name === "string" ? rec.default_name : undefined,
    defaultNameEn: typeof rec.default_name_en === "string" ? rec.default_name_en : undefined,
    columnDefs: rawDefs,
    sheets,
    ...(defaultDashboard ? { defaultDashboard } : {}),
    ...(quickTasks.length > 0 ? { quickTasks } : {}),
    ...(rowAnalysis ? { rowAnalysis } : {}),
    ...(checkRules ? { checkRules } : {}),
    builtin: rec.builtin === true,
    sortOrder: typeof rec.sort_order === "number" ? rec.sort_order : 0,
  };
}

/** 当前数据表可见的模板快捷任务。空配置返回 []，由抽屉保留通用入口。 */
export function quickTasksForSheet(
  template: WorkbookTemplate | undefined,
  templateSheetKey: string | null | undefined,
): WorkbookTemplateQuickTask[] {
  if (!template) return [];
  return (template.quickTasks ?? [])
    .filter((task) => task.sheetKeys.length === 0 || (
      templateSheetKey != null && task.sheetKeys.includes(templateSheetKey)
    ))
    .slice(0, 5);
}

type TemplateSheetInstance = {
  label: string;
  templateSheetKey?: string;
};

/**
 * 新实例直接读取稳定 key；迁移前实例按未改名标签回退，再按创建顺序恢复。
 * 顺序回退只服务旧数据，新实例不会依赖展示名称或数组位置。
 */
export function templateSheetKeyForInstance(
  template: WorkbookTemplate | undefined,
  currentSheet: TemplateSheetInstance | null | undefined,
  instanceSheets: readonly TemplateSheetInstance[],
): string | undefined {
  if (!template || !currentSheet) return undefined;
  if (currentSheet.templateSheetKey) return currentSheet.templateSheetKey;
  const byLabel = template.sheets.find((sheet) => sheet.label === currentSheet.label);
  if (byLabel) return byLabel.key;
  const index = instanceSheets.indexOf(currentSheet);
  return index >= 0 ? template.sheets[index]?.key : undefined;
}

/** 模板实例化时才填新增列语义，不更新模板记录或已有实体表。 */
function columnForNewTemplate(template: WorkbookTemplate, stored: StoredGridFieldDef): GridColumnDef {
  const column = storedColumnToDTO(stored);
  if (column.fieldType !== "date" || column.dateFormat) return column;
  return {
    ...column,
    // 内置债权模板该列由现有申报同步写入完整 submitted_at，不能丢弃时间。
    dateFormat: template.key === "bankruptcy-claims" && column.key === "declared_date"
      ? DEFAULT_DATE_FORMAT : CALENDAR_DATE_FORMAT,
  };
}

/** 模板列定义（stored snake_case）→ 建实体表用的 {@link GridColumnDef}（camelCase）。 */
export function templateColumnDefs(template: WorkbookTemplate): GridColumnDef[] {
  const storedDefs = template.sheets[0]?.columnDefs ?? template.columnDefs;
  return storedDefs.map((column) => columnForNewTemplate(template, column));
}

/** 把模板包的全部数据表转为工作簿实例化输入。 */
export function templateSheetsForCreate(template: WorkbookTemplate): TemplateSheetForCreate[] {
  return template.sheets.map((sheet) => ({
    key: sheet.key,
    label: sheet.label,
    columns: sheet.columnDefs.map((column) => ({
      ...columnForNewTemplate(template, column),
      referenceSheetKey: column.reference_sheet_key,
    })),
    ...(sheet.sampleRecords ? { sampleRecords: sheet.sampleRecords.map((sample) => ({
      key: sample.key,
      values: Object.fromEntries(Object.entries(sample.values).map(([field, value]) => {
        if (
          typeof value === "object"
          && value !== null
          && !Array.isArray(value)
          && typeof (value as Record<string, unknown>).sheet_key === "string"
          && typeof (value as Record<string, unknown>).record_key === "string"
        ) {
          return [field, {
            sheetKey: (value as Record<string, unknown>).sheet_key as string,
            recordKey: (value as Record<string, unknown>).record_key as string,
          }];
        }
        return [field, value];
      })),
    })) } : {}),
  }));
}

/**
 * 直连 `workbook_template` 表的模板 store（纯逻辑工厂；runes 镜像在 workbook-templates.svelte.ts）。
 * 读：`SELECT * FROM workbook_template ORDER BY sort_order`——隔离靠 db 边界，不带鉴权过滤。
 */
export function createWorkbookTemplatesStore(deps: WorkbookTemplatesDeps) {
  const state: WorkbookTemplatesState = {
    loading: false,
    error: null,
    templates: [],
  };

  function emit(): void {
    deps.onChange?.({ loading: state.loading, error: state.error, templates: state.templates });
  }

  async function load(): Promise<void> {
    state.loading = true;
    state.error = null;
    emit();
    try {
      const records = await deps
        .getConn()
        .query<Record<string, unknown>>("SELECT * FROM workbook_template ORDER BY sort_order");
      state.templates = records.map(recordToTemplate);
    } catch (err) {
      state.error = String(err);
    } finally {
      state.loading = false;
      emit();
    }
  }

  function byKey(key: string): WorkbookTemplate | undefined {
    return state.templates.find((tpl) => tpl.key === key);
  }

  async function saveCheckRules(templateId: string, value: unknown): Promise<WorkbookTemplateCheckRules> {
    const template = state.templates.find((candidate) => candidate.id === templateId);
    if (!template) throw new Error(workbookRead().templateMissing);
    const validated = parseTemplateCheckRules(value, template.sheets);
    if (!validated) throw new Error(editorRuntime().rulesRequired);
    await deps.getConn().updateRecord(templateId, {
      check_rules: serializeTemplateCheckRules(validated),
    });
    state.templates = state.templates.map((candidate) => candidate.id === templateId
      ? { ...candidate, checkRules: validated }
      : candidate);
    emit();
    return validated;
  }

  return {
    get loading(): boolean { return state.loading; },
    get error(): string | null { return state.error; },
    get templates(): WorkbookTemplate[] { return state.templates; },
    load,
    byKey,
    saveCheckRules,
  };
}

export type WorkbookTemplatesControllerSnapshot = WorkbookTemplatesSnapshot & {
  loadedDb: string | null;
};

export type WorkbookTemplatesControllerDeps = {
  getWorkspaceDb: () => string | null;
  loadStoreFactory: () => Promise<typeof createWorkbookTemplatesStore>;
  getConn: () => SurrealConn;
  onChange?: (snapshot: WorkbookTemplatesControllerSnapshot) => void;
  retryDelaysMs?: readonly number[];
  schedule?: (callback: () => void, delayMs: number) => () => void;
};

const DEFAULT_TEMPLATE_RETRY_DELAYS_MS = [400, 1200] as const;

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

/**
 * 统计指定模板当前活跃的工作簿数量（排除回收站），用于模板页重复安装提示。
 */
export function countInstalledWorkbooksForTemplate(
  workbooks: ReadonlyArray<{ templateRef?: string; lifecycle?: string }>,
  templateId: string,
): number {
  let count = 0;
  for (const wb of workbooks) {
    if (wb.lifecycle !== "trash" && wb.templateRef === templateId) count += 1;
  }
  return count;
}

/**
 * 按 workspace dbName（而非 Proxy/对象引用）管理模板读取、并发去重、
 * 有限自动重试与切库清理，避免冷启动异步刷新时静默丢弃模板快照。
 */
export function createWorkbookTemplatesController(deps: WorkbookTemplatesControllerDeps) {
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_TEMPLATE_RETRY_DELAYS_MS;
  const schedule = deps.schedule ?? defaultSchedule;

  const state: WorkbookTemplatesControllerSnapshot = {
    loading: false,
    error: null,
    templates: [],
    loadedDb: null,
  };

  let ownerDb: string | null = null;
  let store: ReturnType<typeof createWorkbookTemplatesStore> | undefined;
  let loadRevision = 0;
  let retryAttempt = 0;
  let cancelRetry: (() => void) | undefined;
  let inFlight: { db: string; promise: Promise<void> } | null = null;

  function emit(): void {
    deps.onChange?.({
      loading: state.loading,
      error: state.error,
      templates: state.templates,
      loadedDb: state.loadedDb,
    });
  }

  function clearRetryTimer(): void {
    if (!cancelRetry) return;
    const cancel = cancelRetry;
    cancelRetry = undefined;
    cancel();
  }

  function syncOwner(dbName: string | null): boolean {
    if (dbName === ownerDb) return false;
    clearRetryTimer();
    ownerDb = dbName;
    store = undefined;
    inFlight = null;
    retryAttempt = 0;
    loadRevision += 1;
    state.loading = false;
    state.error = null;
    state.templates = [];
    state.loadedDb = null;
    emit();
    return true;
  }

  function scheduleRetry(dbName: string): void {
    if (retryAttempt >= retryDelays.length) return;
    const delay = retryDelays[retryAttempt];
    retryAttempt += 1;
    clearRetryTimer();
    cancelRetry = schedule(() => {
      cancelRetry = undefined;
      if (deps.getWorkspaceDb() !== dbName) return;
      void runLoad(dbName, true);
    }, delay);
  }

  async function runLoad(dbName: string, isRetry: boolean): Promise<void> {
    if (!isRetry) {
      clearRetryTimer();
      retryAttempt = 0;
    }
    const revision = ++loadRevision;
    state.loading = true;
    state.error = null;
    emit();

    let task: Promise<void> | undefined;
    task = (async () => {
      try {
        const factory = await deps.loadStoreFactory();
        if (revision !== loadRevision || deps.getWorkspaceDb() !== dbName) return;
        store ??= factory({
          getConn: deps.getConn,
          onChange(snapshot) {
            if (revision !== loadRevision || deps.getWorkspaceDb() !== dbName) return;
            state.loading = snapshot.loading;
            state.error = snapshot.error;
            if (!snapshot.error) state.templates = snapshot.templates;
            emit();
          },
        });
        await store.load();
        if (revision !== loadRevision || deps.getWorkspaceDb() !== dbName) return;
        if (store.error) {
          state.loadedDb = null;
          state.error = store.error;
          state.loading = false;
          emit();
          scheduleRetry(dbName);
        } else {
          state.loadedDb = dbName;
          state.error = null;
          state.templates = store.templates;
          state.loading = false;
          retryAttempt = 0;
          emit();
        }
      } catch (err) {
        if (revision !== loadRevision || deps.getWorkspaceDb() !== dbName) return;
        state.loadedDb = null;
        state.error = String(err);
        state.loading = false;
        emit();
        scheduleRetry(dbName);
      } finally {
        if (task && inFlight?.promise === task) inFlight = null;
      }
    })();

    inFlight = { db: dbName, promise: task };
    return task;
  }

  async function load(options: { force?: boolean } = {}): Promise<void> {
    const dbName = deps.getWorkspaceDb();
    syncOwner(dbName);
    if (!dbName) return;
    if (!options.force && inFlight && inFlight.db === dbName) return inFlight.promise;
    return runLoad(dbName, false);
  }

  async function ensureLoaded(): Promise<void> {
    const dbName = deps.getWorkspaceDb();
    syncOwner(dbName);
    if (!dbName) return;
    if (state.loadedDb === dbName && !state.error) return;
    if (inFlight && inFlight.db === dbName) return inFlight.promise;
    return runLoad(dbName, false);
  }

  return {
    get loading(): boolean { return state.loading; },
    get error(): string | null { return state.error; },
    get templates(): WorkbookTemplate[] { return state.templates; },
    get loadedDb(): string | null { return state.loadedDb; },
    load,
    ensureLoaded,
    byKey: (key: string) => state.templates.find((tpl) => tpl.key === key),
    async saveCheckRules(templateId: string, value: unknown) {
      const dbName = deps.getWorkspaceDb();
      if (!store || !dbName || ownerDb !== dbName) throw new Error(workbookRead().templateMissing);
      return store.saveCheckRules(templateId, value);
    },
  };
}
