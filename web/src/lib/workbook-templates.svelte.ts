import type { WorkbookTemplate } from "@surreal-ck/shared/dto";
import { getCurrentWorkspace } from "./workspace-store.svelte";
import { getSurreal } from "./surreal";
import {
  createWorkbookTemplatesController,
  type WorkbookTemplatesControllerSnapshot,
} from "./workbook-templates";

/**
 * Reactive mirror of the pure {@link createWorkbookTemplatesController}.
 * 按 workspace dbName 追踪归属、去重与重试，避免 Proxy 对象引用变化丢弃快照。
 */
const reactive = $state<WorkbookTemplatesControllerSnapshot>({
  loading: false,
  error: null,
  templates: [],
  loadedDb: null,
});

const controller = createWorkbookTemplatesController({
  getWorkspaceDb: () => getCurrentWorkspace()?.dbName ?? null,
  getConn: getSurreal,
  loadStoreFactory: async () => (await import("./workbook-templates")).createWorkbookTemplatesStore,
  onChange(snapshot) {
    reactive.loading = snapshot.loading;
    reactive.error = snapshot.error;
    reactive.templates = snapshot.templates;
    reactive.loadedDb = snapshot.loadedDb;
  },
});

export const workbookTemplatesStore = {
  get loading(): boolean { return reactive.loading; },
  get error(): string | null { return reactive.error; },
  get templates(): WorkbookTemplate[] { return reactive.templates; },
  get loadedDb(): string | null { return reactive.loadedDb; },

  load: (options?: { force?: boolean }) => controller.load(options),
  ensureLoaded: () => controller.ensureLoaded(),
  byKey: (key: string) => reactive.templates.find((template) => template.key === key),
  saveCheckRules: (templateId: string, value: unknown) => controller.saveCheckRules(templateId, value),
};
