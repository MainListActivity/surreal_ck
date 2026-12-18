import type { WorkbookTemplate } from "@surreal-ck/shared/dto";
import { editorRuntime } from "./i18n/editor-runtime";
import { getCurrentWorkspace } from "./workspace-store.svelte";
import { getSurreal } from "./surreal";
import type { WorkbookTemplatesSnapshot } from "./workbook-templates";

/**
 * Reactive mirror of the pure {@link createWorkbookTemplatesStore}. 纯逻辑层持有真实状态并
 * emit 快照，这里把它转入 Svelte 5 runes，供首页 / 模板选择页响应式更新。
 */
const reactive = $state<WorkbookTemplatesSnapshot>({
  loading: false,
  error: null,
  templates: [],
});

let owner: ReturnType<typeof getCurrentWorkspace>;
let store: ReturnType<typeof import("./workbook-templates").createWorkbookTemplatesStore> | undefined;
async function load() {
  const workspace = getCurrentWorkspace();
  if (workspace !== owner) {
    owner = workspace;
    store = undefined;
    reactive.templates = [];
  }
  reactive.error = null;
  reactive.loading = true;
  try {
    await loadForWorkspace(workspace);
  } catch (error) {
    if (workspace === getCurrentWorkspace()) {
      reactive.error = String(error);
      reactive.loading = false;
    }
  }
}

async function loadForWorkspace(workspace: ReturnType<typeof getCurrentWorkspace>) {
  const { createWorkbookTemplatesStore } = await import("./workbook-templates");
  if (workspace !== getCurrentWorkspace()) return;
  store ??= createWorkbookTemplatesStore({
    getConn: getSurreal,
    onChange(snapshot) {
      if (workspace !== getCurrentWorkspace()) return;
      reactive.loading = snapshot.loading;
      reactive.error = snapshot.error;
      reactive.templates = snapshot.templates;
    },
  });
  await store.load();
}

export const workbookTemplatesStore = {
  get loading(): boolean { return reactive.loading; },
  get error(): string | null { return reactive.error; },
  get templates(): WorkbookTemplate[] { return reactive.templates; },

  load,
  byKey: (key: string) => reactive.templates.find(template => template.key === key),
  async saveCheckRules(templateId: string, value: unknown) {
    // 只有已加载的模板可编辑，保存时不再等待分包。
    if (!store || owner !== getCurrentWorkspace()) throw new Error(editorRuntime().templateMissing);
    return store.saveCheckRules(templateId, value);
  },
};
