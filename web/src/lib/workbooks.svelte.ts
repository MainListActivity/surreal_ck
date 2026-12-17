import type { InitialWorkbooks } from "./initial-workbooks";
import type { RecordIdString } from "@surreal-ck/shared/dto";
import { getSurreal } from "./surreal";
import { getCurrentUser, getCurrentWorkspace } from "./workspace-store.svelte";
import { loadWorkspaceQuota } from "./quota/client";
import { csvCommitStore } from "./import-write-ack";
import {
  createWorkbooksStore,
  type CreateFromTemplateOptions,
  type CsvWorkbookImportInput,
  type XlsxWorkbookImportInput,
  type TemplateForCreate,
  type WorkbookRow,
  type WorkbooksSnapshot,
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
});

const store = createWorkbooksStore({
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
  },
});

export const workbooksStore = {
  get loading(): boolean { return reactive.loading; },
  get error(): string | null { return reactive.error; },
  get importError(): string | null { return reactive.importError; },
  get writeIssue() { return reactive.writeIssue; },
  get workbooks(): WorkbookRow[] { return reactive.workbooks; },

  load: (initial?: InitialWorkbooks) => store.load(initial),
  clearImportError: () => store.clearImportError(),
  createBlank: (name: string, nameColumnLabel?: string) => store.createBlank(name, nameColumnLabel),
  importCsvWorkbook: (input: CsvWorkbookImportInput) => store.importCsvWorkbook(input),
  importXlsxWorkbook: (input: XlsxWorkbookImportInput) => store.importXlsxWorkbook(input),
  createFromTemplate: (
    template: TemplateForCreate,
    name?: string,
    options?: CreateFromTemplateOptions,
  ) => store.createFromTemplate(template, name, options),
  rename: (id: RecordIdString | string, name: string) => store.rename(id, name),
};
