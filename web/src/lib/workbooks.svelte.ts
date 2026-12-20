import { describeLoadError } from "./workbook-data";
import { createWorkbookList } from "./workbook-list";
import type { InitialWorkbooks } from "./initial-workbooks";
import type { RecordIdString } from "@surreal-ck/shared/dto";
import { getSurreal } from "./surreal";
import { getCurrentUser, getCurrentWorkspace } from "./workspace-store.svelte";
import { loadWorkspaceQuota } from "./quota/client";
import { csvCommitStore } from "./import-write-ack";
import type {
  WorkbooksDeps,
  CreateFromTemplateOptions,
  CsvWorkbookImportInput,
  XlsxWorkbookImportInput,
  TemplateForCreate,
  WorkbookRow,
  WorkbooksSnapshot,
} from "./workbooks";

/**
 * Reactive mirror of the pure {@link createWorkbooksStore}. The logic layer
 * (unit-tested in workbooks.test.ts) holds the real state and emits snapshots;
 * this file republishes them into Svelte 5 runes so the workbook nav updates.
 */
const reactive = $state<WorkbooksSnapshot>({
  loading: false,
  error: null,
  importError: null,
  writeIssue: null,
  workbooks: [],
  trashWorkbooks: [],
});

const deps: WorkbooksDeps = {
  getConn: getSurreal,
  csvCommitStore: () => {
    const subject = getCurrentUser()?.subject;
    const database = getCurrentWorkspace()?.dbName;
    if (!subject || !database) return;
    try { return csvCommitStore(globalThis.sessionStorage, subject, database); } catch { /* 隐私模式 */ }
  },
  // CV02：建簿前按工作区配额视图预检实体表容量（所需/缺口提示）。
  // 读数不可得时返回 null，由引擎配额原子兜底。
  getWorkspaceQuotaView: async () => {
    const slug = getCurrentWorkspace()?.slug;
    if (!slug) return null;
    return loadWorkspaceQuota(slug);
  },
  onChange(snapshot) {
    reactive.loading = snapshot.loading;
    reactive.error = snapshot.error;
    reactive.importError = snapshot.importError;
    reactive.writeIssue = snapshot.writeIssue;
    reactive.workbooks = snapshot.workbooks;
    reactive.trashWorkbooks = snapshot.trashWorkbooks;
  },
};
const store = createWorkbookList(deps);

// 写入模块与首屏读取共享列表及错误状态。加载期间发生切库时，不能把旧操作发到新库。
let writer: ReturnType<typeof import("./workbooks").createWorkbooksStore> | undefined;
type Writer = NonNullable<typeof writer>;
async function write<T>(action: (store: Writer) => Promise<T>, failure: T, field: "error" | "importError" = "error"): Promise<T> {
  const workspaceDb = getCurrentWorkspace()?.dbName;
  const subject = getCurrentUser()?.subject;
  if (!workspaceDb) return failure;
  try {
    const connection = getSurreal();
    if (!writer) {
      const { createWorkbooksStore } = await import("./workbooks");
      if (workspaceDb !== getCurrentWorkspace()?.dbName || subject !== getCurrentUser()?.subject || connection !== getSurreal()) return failure;
      writer ??= createWorkbooksStore(deps, store);
    }
  } catch (error) {
    if (workspaceDb === getCurrentWorkspace()?.dbName && subject === getCurrentUser()?.subject) {
      store.state[field] = describeLoadError(error);
      store.emit();
    }
    return failure;
  }
  return action(writer);
}

export const workbooksStore = {
  get loading(): boolean { return reactive.loading; },
  get error(): string | null { return reactive.error; },
  get importError(): string | null { return reactive.importError; },
  get writeIssue() { return reactive.writeIssue; },
  get workbooks(): WorkbookRow[] { return reactive.workbooks; },
  get trashWorkbooks(): WorkbookRow[] { return reactive.trashWorkbooks; },

  load: (initial?: InitialWorkbooks) => store.load(initial),
  clearImportError: () => store.clearImportError(),
  createBlank: (name: string, nameColumnLabel?: string) => write(w => w.createBlank(name, nameColumnLabel), null),
  importCsvWorkbook: (input: CsvWorkbookImportInput) => write(w => w.importCsvWorkbook(input), null, "importError"),
  importXlsxWorkbook: (input: XlsxWorkbookImportInput) => write(w => w.importXlsxWorkbook(input), null, "importError"),
  createFromTemplate: (
    template: TemplateForCreate,
    name?: string,
    options?: CreateFromTemplateOptions,
  ) => write(w => w.createFromTemplate(template, name, options), null),
  rename: (id: RecordIdString | string, name: string) => write(w => w.rename(id, name), false),
  listTrash: () => write(w => w.listTrash(), []),
  trash: (id: RecordIdString | string) => write(w => w.trash(id), false),
  restore: (id: RecordIdString | string) => write(w => w.restore(id), false),
};
