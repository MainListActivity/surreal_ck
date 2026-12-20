<script lang="ts">
  import { untrack } from "svelte";
  import { countInstalledWorkbooksForTemplate, templateColumnDefs, templateSheetsForCreate } from "../lib/workbook-templates";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import {
    FileQuestion,
    Landmark,
    Network,
    Scale,
    SearchCheck,
    ShieldCheck,
    type Icon as IconType,
  } from "@lucide/svelte";
  import { workbooksStore } from "../lib/workbooks.svelte";
  import { workbookTemplatesStore } from "../lib/workbook-templates.svelte";
  import { canWriteSharedStructure as canWriteSharedStructureFn } from "../lib/permissions.svelte";
  import type { WorkbookTemplate } from "@surreal-ck/shared/dto";
  import TemplateCheckRulesDialog from "../components/TemplateCheckRulesDialog.svelte";
  import { describeWriteError } from "../lib/workbook-data";
  import { homeCatalog } from "../lib/i18n/home";
  import { displayNameFor, localeTag } from "../lib/i18n/locale";

  // 模板选择页：列出 workspace 内 workbook_template 数据行，点选即按模板建工作簿（带类型）。
  // 类型语义全在模板数据里——本页不硬编码任何行业类型，只渲染数据 + 触发 createFromTemplate。
  let {
    onopen,
    onback,
  }: {
    onopen?: (workbookId: string) => void;
    onback?: () => void;
  } = $props();

  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  let workbooksLoadedForDb = $state("");
  let creatingKey = $state<string | null>(null);
  let includeSampleData = $state(true);
  const language = $derived($homeCatalog.language);
  const copy = $derived($homeCatalog.messages.templates);
  // 中文保留存储层原始错误；英文统一显示本地化提示。
  let createIssue = $state<{ detail?: string; storeMessage?: string } | null>(null);
  const createError = $derived(
    !createIssue ? ""
      : createIssue.detail !== undefined ? copy.createFailedDetail(createIssue.detail)
      : language === "zh" ? createIssue.storeMessage ?? copy.createFailed : copy.createFailed,
  );
  let configuringTemplate = $state<WorkbookTemplate | null>(null);

  // 模板 icon 名（lucide kebab-case，存在数据里）→ 组件。未知图标回退通用图标。
  const ICONS: Record<string, typeof IconType> = {
    scale: Scale,
    network: Network,
    "shield-check": ShieldCheck,
    "search-check": SearchCheck,
    landmark: Landmark,
  };

  function iconFor(name: string | undefined): typeof IconType {
    return (name && ICONS[name]) || FileQuestion;
  }

  $effect(() => {
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      void workbookTemplatesStore.ensureLoaded();
      if (workbooksLoadedForDb !== db || workbooksStore.error) {
        void workbooksStore.load().then(() => {
          if (workspaceDb === db && !workbooksStore.error) workbooksLoadedForDb = db;
        });
      }
    });
  });

  async function createFrom(template: WorkbookTemplate) {
    if (creatingKey || !canWriteSharedStructure) return;
    const installedCount = countInstalledWorkbooksForTemplate(workbooksStore.workbooks, template.id);
    if (installedCount > 0) {
      const label = displayNameFor(language, template.label, template.labelEn) || template.key;
      if (!window.confirm(copy.duplicateConfirm(label, installedCount))) return;
    }
    creatingKey = template.key;
    createIssue = null;
    try {
      const sheets = templateSheetsForCreate(template);
      const columns = templateColumnDefs(template);
      const wb = await workbooksStore.createFromTemplate({
        id: template.id,
        defaultName: displayNameFor(language, template.defaultName, template.defaultNameEn) ?? undefined,
        sheets: sheets.length ? sheets : undefined,
        columns: sheets.length ? undefined : columns,
        defaultDashboard: template.defaultDashboard,
      }, undefined, { includeSampleData, untitledName: $homeCatalog.messages.untitledWorkbook });
      if (wb) onopen?.(wb.id);
      else createIssue = { storeMessage: workbooksStore.error ?? undefined };
    } catch (err) {
      createIssue = { detail: describeWriteError(err) };
    } finally {
      creatingKey = null;
    }
  }
</script>

<section class="templates" lang={localeTag(language)}>
  <div class="content">
    <header class="head">
      <div>
        <h1>{copy.title}</h1>
        <p>{copy.intro}</p>
      </div>
      <button type="button" class="back" onclick={() => onback?.()}>{copy.back}</button>
    </header>

    <fieldset class="sample-choice" disabled={!!creatingKey || !canWriteSharedStructure}>
      <legend>{copy.initialData}</legend>
      <label>
        <input type="radio" name="sample-data" value={true} bind:group={includeSampleData} />
        <span><strong>{copy.withSample}</strong><small>{copy.withSampleHint}</small></span>
      </label>
      <label>
        <input type="radio" name="sample-data" value={false} bind:group={includeSampleData} />
        <span><strong>{copy.blank}</strong><small>{copy.blankHint}</small></span>
      </label>
    </fieldset>

    {#if createError}<div class="state error" role="alert">{createError}</div>{/if}

    {#if workbookTemplatesStore.loading}
      <div class="state">{copy.loading}</div>
    {:else if workbookTemplatesStore.error}
      <div class="state error" role="alert">
        <p>{language === "zh" ? workbookTemplatesStore.error : copy.loadFailed}</p>
        <button type="button" class="back" onclick={() => void workbookTemplatesStore.load({ force: true })}>{$homeCatalog.messages.retry}</button>
      </div>
    {:else if workbookTemplatesStore.templates.length === 0}
      <div class="state">{copy.none}</div>
    {:else}
      <div class="grid">
        {#each workbookTemplatesStore.templates as tpl (tpl.id)}
          {@const Ico = iconFor(tpl.icon)}
          {@const description = displayNameFor(language, tpl.description, tpl.descriptionEn)}
          {@const installedCount = countInstalledWorkbooksForTemplate(workbooksStore.workbooks, tpl.id)}
          <article class="card">
            <button class="use-template" type="button" onclick={() => createFrom(tpl)} disabled={!!creatingKey || !canWriteSharedStructure}>
              <span class="badge" style={`background:${tpl.accent ?? "#8C8472"}1A;color:${tpl.accent ?? "#6F6859"}`}><Ico size={22} /></span>
              <strong>{displayNameFor(language, tpl.label, tpl.labelEn)}</strong>
              {#if installedCount > 0}<span class="installed-tag">{copy.alreadyInstalled(installedCount)}</span>{/if}
              {#if description}<small>{description}</small>{/if}
              <span class="action">{creatingKey === tpl.key ? copy.creating : (canWriteSharedStructure ? copy.use : copy.needsAdmin)}</span>
            </button>
            {#if canWriteSharedStructure}<button class="configure" type="button" onclick={() => (configuringTemplate = tpl)}>{copy.configureRules}{tpl.checkRules ? ` · ${tpl.checkRules.version}` : ""}</button>{/if}
          </article>
        {/each}
      </div>
    {/if}
  </div>
</section>

{#if configuringTemplate}<TemplateCheckRulesDialog template={configuringTemplate} onclose={() => (configuringTemplate = null)} />{/if}

<style>
  .templates {
    display: flex;
    flex: 1;
    flex-direction: column;
    overflow: hidden;
    background: var(--bg);
  }

  .content {
    flex: 1;
    overflow: auto;
    padding: 44px 48px 72px;
  }

  .content > * {
    max-width: 1100px;
    margin-left: auto;
    margin-right: auto;
  }

  .head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 24px;
    margin-bottom: 30px;
  }

  h1 {
    margin: 0 0 8px;
    color: var(--text-1);
    font-family: var(--font-serif);
    font-size: 32px;
    font-weight: 600;
    letter-spacing: -.3px;
  }

  .head p {
    margin: 0;
    max-width: 560px;
    color: var(--text-2);
    font-size: 13.5px;
    line-height: 1.55;
  }

  .back {
    flex-shrink: 0;
    height: 38px;
    padding: 0 16px;
    border: 1px solid var(--border-dark);
    border-radius: 10px;
    background: var(--surface);
    color: var(--text-1);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .back:hover {
    border-color: var(--primary);
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 16px;
  }

  .sample-choice {
    display: flex;
    align-items: stretch;
    gap: 12px;
    margin: 0 0 24px;
    padding: 0;
    border: 0;
  }

  .sample-choice legend {
    margin-bottom: 9px;
    color: var(--text-2);
    font-size: 12px;
    font-weight: 700;
  }

  .sample-choice label {
    display: flex;
    flex: 1;
    gap: 10px;
    padding: 13px 14px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    cursor: pointer;
  }

  .sample-choice label:has(input:checked) {
    border-color: var(--primary);
    box-shadow: 0 0 0 1px var(--primary);
  }

  .sample-choice input {
    margin: 3px 0 0;
    accent-color: var(--primary);
  }

  .sample-choice span {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .sample-choice strong {
    color: var(--text-1);
    font-size: 13px;
  }

  .sample-choice small {
    color: var(--text-3);
    font-size: 11.5px;
    font-weight: 400;
  }

  .card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--surface);
    text-align: left;
    transition: border-color .18s ease, box-shadow .18s ease, transform .18s ease;
  }

  .card:hover {
    transform: translateY(-3px);
    border-color: var(--border-dark);
    box-shadow: 0 18px 36px -20px rgba(34, 30, 23, .4);
  }

  .use-template { display: flex; width: 100%; flex: 1; flex-direction: column; align-items: flex-start; gap: 8px; padding: 20px; border: 0; background: transparent; text-align: left; cursor: pointer; }
  .use-template:disabled { opacity: .6; cursor: not-allowed; }
  .configure { width: calc(100% - 40px); margin: 0 20px 16px; padding: 8px 0 0; border: 0; border-top: 1px solid var(--border); background: transparent; color: var(--text-2); font-size: 11.5px; text-align: left; cursor: pointer; }

  .badge {
    display: grid;
    width: 46px;
    height: 46px;
    place-items: center;
    border-radius: 13px;
  }

  .card strong {
    color: var(--text-1);
    font-size: 15px;
    font-weight: 700;
  }

  .card small {
    color: var(--text-3);
    font-size: 12.5px;
    line-height: 1.45;
  }

  .action {
    margin-top: 6px;
    color: var(--primary);
    font-size: 12.5px;
    font-weight: 600;
  }

  .state {
    padding: 56px 0;
    color: var(--text-3);
    font-size: 13.5px;
    text-align: center;
  }

  .state.error {
    color: var(--error);
  }

  .installed-tag {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--primary-light);
    color: var(--primary);
    font-size: 11px;
    font-weight: 600;
  }
</style>
