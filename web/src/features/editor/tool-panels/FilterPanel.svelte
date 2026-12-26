<script lang="ts">
  import { isCreditorSubjectType, professionalEntryOptions, professionalFilterOptionLabel } from "../../../lib/professional-field-label";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { CALENDAR_DATE_REVIEW, isCalendarDateFormat } from "@surreal-ck/shared/date-format";
  import { X, Plus } from "@lucide/svelte";
  import { SelectMenu } from "$lib/components/ui/select/index.js";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import type { FilterOp, GridColumnDef } from "@surreal-ck/shared/dto";
  import { cleanFilterDrafts, filterValueKind, type FilterDraft } from "./tool-drafts";

  const copy = $derived($editorCatalog.messages);
  const tableName = $derived(editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId)?.tableName);
  let legacyPresent = $state<boolean | null>(null);
  $effect(() => {
    // 切表/工作簿重新绑定，取消旧查询的回执；普通表无此额外检查。
    if (tableName !== "creditor_roster" || !editorStore.activeSheetId) {
      legacyPresent = null;
      return;
    }
    return editorStore.watchLegacyCreditorPresence((value) => { legacyPresent = value; });
  });

  function filterOptions(column: GridColumnDef): readonly string[] {
    if (!isCreditorSubjectType(tableName, column.key)) return column.options ?? [];
    const choices = professionalEntryOptions(tableName, column.key, column.options);
    return legacyPresent === true ? [...choices, "individual"] : choices;
  }

  let nextId = 0;
  let drafts = $state<FilterDraft[]>(
    (editorStore.viewParams.filters ?? []).map((f) => ({ ...f, id: nextId++ })),
  );
  let mode = $state<"and" | "or">(editorStore.viewParams.filterMode ?? "and");

  const opOptions = $derived<Array<{ op: FilterOp; label: string }>>([
    { op: "eq", label: copy.equals },
    { op: "neq", label: copy.notEquals },
    { op: "gt", label: copy.greaterThan },
    { op: "gte", label: copy.atLeast },
    { op: "lt", label: copy.lessThan },
    { op: "lte", label: copy.atMost },
    { op: "contains", label: copy.contains },
    { op: "not_contains", label: copy.notContains },
    { op: "in", label: copy.inList },
    { op: "is_null", label: copy.isEmpty },
    { op: "is_not_null", label: copy.isNotEmpty },
  ]);

  const fieldOptions = $derived(editorStore.columns.map((col) => ({ value: col.key, label: col.label })));
  const filterOpOptions = $derived(opOptions.map((opt) => ({ value: opt.op, label: opt.label })));

  function defaultKey(): string {
    return editorStore.columns[0]?.key ?? "";
  }

  function addClause() {
    drafts = [...drafts, { id: nextId++, key: defaultKey(), op: "eq", value: "" }];
  }

  function removeClause(id: number) {
    drafts = drafts.filter((d) => d.id !== id);
  }

  function inputTypeFor(col: GridColumnDef | undefined): string {
    if (!col) return "text";
    if (col.fieldType === "number" || col.fieldType === "decimal" || col.fieldType === "formula") return "number";
    if (col.fieldType === "date") return "date";
    return "text";
  }

  async function apply() {
    const cleaned = cleanFilterDrafts(
      drafts,
      editorStore.columns.map((c) => c.key),
    );
    await editorStore.setFilters(cleaned, mode);
  }

  async function clearAll() {
    drafts = [];
    await editorStore.setFilters([], mode);
  }
</script>

<div class="tool-panel">
  <header>
    <strong>{copy.filter}</strong>
    <div class="mode">
      <label><input type="radio" bind:group={mode} value="and" />{copy.and}</label>
      <label><input type="radio" bind:group={mode} value="or" />{copy.or}</label>
    </div>
  </header>

  {#if drafts.length === 0}
    <p class="hint">{copy.noFilters}</p>
  {/if}

  {#each drafts as draft (draft.id)}
    {@const col = editorStore.columns.find((c) => c.key === draft.key)}
    {@const valueKind = filterValueKind(draft.op)}
    {@const calendar = col?.fieldType === "date" && isCalendarDateFormat(col.dateFormat)}
    <div class="row">
      <SelectMenu
        compact
        value={draft.key}
        options={fieldOptions}
        ariaLabel={copy.filterField}
        onChange={(next) => { draft.key = next; if (draft.value === CALENDAR_DATE_REVIEW) draft.value = ""; }}
      />
      <SelectMenu
        compact
        value={draft.op}
        options={calendar ? filterOpOptions.filter((opt) => !["contains", "not_contains"].includes(opt.value)) : filterOpOptions}
        ariaLabel={copy.filterCondition}
        onChange={(next) => { draft.op = next as FilterOp; if (draft.value === CALENDAR_DATE_REVIEW && next !== "eq" && next !== "neq") draft.value = ""; }}
      />
      {#if valueKind === "scalar"}
        {#if col?.fieldType === "single_select"}
          <div class="select-filter-value">
            <SelectMenu
              compact
              value={String(draft.value ?? "")}
              options={[{ value: "", label: "—" }, ...filterOptions(col).map((opt) => ({ value: opt, label: professionalFilterOptionLabel(tableName, col.key, opt, $editorCatalog.language) }))]}
              ariaLabel={copy.filterValue}
              onChange={(next) => (draft.value = next)}
            />
            {#if isCreditorSubjectType(tableName, col.key) && legacyPresent === null}
              <small class="hint" role="status">{copy.creditorLegacyUnknown}</small>
            {:else if isCreditorSubjectType(tableName, col.key) && legacyPresent === false && draft.value === "individual"}
              <small class="hint">{copy.creditorLegacyUnavailable}</small>
              <button type="button" class="ghost-btn" onclick={() => removeClause(draft.id)}>{copy.clear}</button>
            {/if}
          </div>
        {:else if col?.fieldType === "checkbox"}
          <SelectMenu
            compact
            value={String(draft.value ?? "true")}
            options={[{ value: "true", label: copy.yes }, { value: "false", label: copy.no }]}
            ariaLabel={copy.checkboxValue}
            onChange={(next) => (draft.value = next)}
          />
        {:else if calendar && (draft.op === "eq" || draft.op === "neq")}
          <div class="calendar-filter-value">
            {#if draft.value !== CALENDAR_DATE_REVIEW}
              <input type="date" bind:value={draft.value} placeholder={copy.value} />
            {/if}
            <button type="button" class="ghost-btn" aria-pressed={draft.value === CALENDAR_DATE_REVIEW}
              onclick={() => (draft.value = draft.value === CALENDAR_DATE_REVIEW ? "" : CALENDAR_DATE_REVIEW)}>
              {copy.calendarDateReview}{draft.value === CALENDAR_DATE_REVIEW ? " ✓" : ""}
            </button>
          </div>
        {:else}
          <input type={inputTypeFor(col)} bind:value={draft.value} placeholder={copy.value} />
        {/if}
      {:else if valueKind === "array"}
        <input type="text" bind:value={draft.value} placeholder={copy.multiValueHint} />
      {:else}
        <span class="placeholder">—</span>
      {/if}
      <button class="icon-btn" onclick={() => removeClause(draft.id)} title={copy.delete}>
        <X size={12} />
      </button>
    </div>
  {/each}

  <footer>
    <button class="ghost-btn" onclick={addClause}>
      <Plus size={12} />{copy.addCondition}
    </button>
    <div class="spacer"></div>
    {#if drafts.length > 0}
      <button class="ghost-btn" onclick={clearAll}>{copy.clear}</button>
    {/if}
    <button class="primary-btn" onclick={apply} disabled={editorStore.loading}>{copy.apply}</button>
  </footer>
</div>

<style>
  .calendar-filter-value, .select-filter-value { display: flex; flex-direction: column; min-width: 0; }
  .calendar-filter-value input { width: 100%; }
  .tool-panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: var(--text-1);
    font-size: 12px;
    font-weight: 600;
  }

  .mode {
    display: flex;
    gap: 10px;
    color: var(--text-3);
    font-size: 11px;
    font-weight: 400;
  }

  .mode label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .hint {
    margin: 0;
    color: var(--text-3);
    font-size: 11px;
  }

  .row {
    display: grid;
    grid-template-columns: 140px 130px 1fr 24px;
    align-items: center;
    gap: 8px;
  }

  input {
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-1);
    font-size: 12px;
    outline: none;
  }

  .placeholder {
    color: var(--text-3);
    font-size: 12px;
    text-align: center;
  }

  .icon-btn {
    display: inline-flex;
    width: 24px;
    height: 24px;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--text-3);
  }

  .icon-btn:hover {
    background: var(--bg);
    color: var(--text-1);
  }

  footer {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-top: 4px;
    border-top: 1px dashed var(--border);
    margin-top: 4px;
    padding-top: 10px;
  }

  .spacer {
    flex: 1;
  }

  .ghost-btn {
    height: 26px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-2);
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .primary-btn {
    height: 26px;
    padding: 0 14px;
    border: 0;
    border-radius: 6px;
    background: var(--primary);
    color: #fff;
    font-size: 12px;
  }

  .primary-btn:disabled {
    opacity: 0.5;
  }
</style>
