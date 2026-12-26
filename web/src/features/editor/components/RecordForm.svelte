<script lang="ts">
  import { professionalEntryOptions, professionalEntryValue, professionalOptionLabel } from "../../../lib/professional-field-label";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { fieldHints, fieldIssue } from "../../../lib/i18n/field-feedback";
  import LazyScreen from "../../../components/LazyScreen.svelte";
  import RecordPicker from "../components/DeferredRecordPicker.svelte";
  import type { GridColumnDef, RecordIdString } from "@surreal-ck/shared/dto";
  import { calendarDateReviewValue, formatDateValue, isCalendarDateFormat, toDateInputValue } from "@surreal-ck/shared/date-format";

  const copy = $derived($editorCatalog.messages);

  // ── 字段输入支持（07e 起）──────────────────────────────────────
  // 文本/数字/勾选/单选/引用 输入均已接通（引用走 RecordPicker 直连）。
  // 日历日可直接填写，旧日期时间字段的表单暂仍为只读展示。

  let {
    columns,
    tableName,
    values,
    errors = {},
    disabled = false,
    dense = false,
  }: {
    columns: GridColumnDef[];
    tableName?: string;
    values: Record<string, unknown>;
    errors?: Record<string, string>;
    disabled?: boolean;
    dense?: boolean;
  } = $props();

  function updateText(key: string, value: string) {
    values[key] = value;
  }

  function updateNumber(key: string, value: string) {
    values[key] = value === "" ? null : Number(value);
  }

  function updateCheckbox(key: string, checked: boolean) {
    values[key] = checked;
  }

  function updateReference(col: GridColumnDef, next: RecordIdString | RecordIdString[] | null) {
    values[col.key] = next;
  }

  function isLongText(col: GridColumnDef) {
    return col.fieldType === "text"
      && ((col.constraints?.maxLength ?? 0) > 120 || /note|desc|remark|memo|备注|说明|描述/.test(`${col.key}${col.label}`));
  }

  function typeLabel(fieldType: string) {
    switch (fieldType) {
      case "text": return copy.text;
      case "single_select": return copy.singleSelect;
      case "number": return copy.integer;
      case "decimal": return copy.decimal;
      case "date": return copy.date;
      case "checkbox": return copy.checkbox;
      case "reference": return copy.reference;
      case "formula": return copy.formula;
      default: return fieldType;
    }
  }
</script>

<div class:form-grid={!dense} class:form-stack={dense}>
  {#each columns as col}
    {@const choices = professionalEntryOptions(tableName, col.key, col.options)}
    {@const hints = fieldHints(col, copy, choices)}
    {@const currentChoice = professionalEntryValue(tableName, col.key, String(values[col.key] ?? ""))}
    {@const shortChoiceGroup = col.fieldType === "single_select" && choices.length > 0 && choices.length <= 5}
    <svelte:element this={shortChoiceGroup ? "div" : "label"} class="field" class:span-all={!dense && isLongText(col)}>
      <span class="field-label">
        <span>
          {col.label}
          {#if col.required}<b>*</b>{/if}
        </span>
        <em>{typeLabel(col.fieldType)}</em>
      </span>

      {#if col.fieldType === "formula"}
        <input type="text" value={values[col.key] == null ? "" : String(values[col.key])} readonly />
      {:else if col.fieldType === "single_select"}
        {#if shortChoiceGroup}
          <div class="radio-list" role="group" aria-label={col.label}>
            {#each choices as opt}
              <button
                type="button"
                class:active={currentChoice === opt}
                aria-pressed={currentChoice === opt}
                disabled={disabled}
                onclick={() => { if (currentChoice !== opt) updateText(col.key, opt); }}
              >
                <span></span>{professionalOptionLabel(tableName, col.key, opt, $editorCatalog.language)}
              </button>
            {/each}
          </div>
        {:else}
          <LazyScreen load={() => import("$lib/components/ui/select/select-menu.svelte")}>
            {#snippet children(SelectMenu)}
              <SelectMenu
                value={currentChoice}
                disabled={disabled}
                options={[{ value: "", label: copy.selectOption }, ...choices.map((opt) => ({ value: opt, label: professionalOptionLabel(tableName, col.key, opt, $editorCatalog.language) }))]}
                ariaLabel={col.label}
                onChange={(next) => { if (currentChoice !== next) updateText(col.key, next); }}
              />
            {/snippet}
          </LazyScreen>
        {/if}
      {:else if col.fieldType === "checkbox"}
        <span class="switch-row">
          <input
            type="checkbox"
            checked={Boolean(values[col.key])}
            disabled={disabled}
            onchange={(event) => updateCheckbox(col.key, event.currentTarget.checked)}
          />
          <i>{Boolean(values[col.key]) ? copy.yes : copy.no}</i>
        </span>
      {:else if col.fieldType === "date"}
        {#if isCalendarDateFormat(col.dateFormat) && calendarDateReviewValue(values[col.key])}
          <span class="stub-input">{formatDateValue(values[col.key], col.dateFormat, copy.calendarDateReview)}</span>
        {:else if isCalendarDateFormat(col.dateFormat)}
          <input
            type="date"
            value={toDateInputValue(values[col.key])}
            disabled={disabled}
            onchange={(event) => {
              // 未改变日历日时，不把旧值中可能存在的时刻重写成零点。
              const next = event.currentTarget.value;
              if (next !== toDateInputValue(values[col.key])) updateText(col.key, next);
            }}
          />
        {:else}
          <span class="stub-input" title={copy.dateEditorHint}>
            {formatDateValue(values[col.key], col.dateFormat) || copy.dateEditorUnavailable}
          </span>
        {/if}
      {:else if col.fieldType === "reference"}
        {#if col.referenceTable}
          <RecordPicker
            value={values[col.key] as RecordIdString | RecordIdString[] | null}
            table={col.referenceTable}
            displayKey={col.referenceDisplayKey}
            multiple={Boolean(col.referenceMultiple)}
            disabled={disabled}
            fullWidth
            ariaLabel={col.label}
            onChange={(next) => updateReference(col, next)}
          />
        {:else}
          <span class="muted-hint">{copy.missingReferenceTable}</span>
        {/if}
      {:else if col.fieldType === "number" || col.fieldType === "decimal"}
        <input
          type="number"
          value={values[col.key] == null ? "" : String(values[col.key])}
          min={col.constraints?.min}
          max={col.constraints?.max}
          step={col.constraints?.step ?? (col.fieldType === "number" ? 1 : "any")}
          disabled={disabled}
          onchange={(event) => updateNumber(col.key, event.currentTarget.value)}
        />
      {:else if isLongText(col)}
        <textarea
          value={values[col.key] == null ? "" : String(values[col.key])}
          maxlength={col.constraints?.maxLength}
          disabled={disabled}
          rows="5"
          placeholder={copy.awaitingResponse}
          oninput={(event) => updateText(col.key, event.currentTarget.value)}
        ></textarea>
      {:else}
        <input
          type="text"
          value={values[col.key] == null ? "" : String(values[col.key])}
          maxlength={col.constraints?.maxLength}
          disabled={disabled}
          placeholder={copy.awaitingResponse}
          oninput={(event) => updateText(col.key, event.currentTarget.value)}
        />
      {/if}

      {#if hints.length || errors[col.key]}
        <small class:error={Boolean(errors[col.key])}>
          {#if errors[col.key]}
            {fieldIssue(errors[col.key], copy)}
          {:else}
            {hints.join(" / ")}
          {/if}
        </small>
      {/if}
    </svelte:element>
  {/each}
</div>

<style>
  .form-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px 10px;
  }

  .form-stack {
    display: grid;
    gap: 12px;
  }

  .field {
    display: block;
  }

  .span-all {
    grid-column: 1 / -1;
  }

  .field-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 6px;
    color: var(--text-1);
    font-size: 13px;
    font-weight: 700;
  }

  .field-label em {
    color: var(--text-3);
    font-size: 11px;
    font-style: normal;
    font-weight: 500;
  }

  input,
  textarea {
    width: 100%;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    outline: none;
    color: var(--text-1);
    font-size: 13px;
    background: var(--surface);
    transition: border-color .14s ease, box-shadow .14s ease, background .14s ease;
  }

  textarea {
    min-height: 118px;
    resize: vertical;
  }

  input:focus,
  textarea:focus {
    border-color: var(--primary);
    background: var(--surface);
    box-shadow: 0 0 0 3px var(--primary-light);
  }

  .switch-row {
    display: flex;
    height: 36px;
    align-items: center;
    gap: 8px;
    padding: 0 2px;
  }

  .switch-row input {
    width: 34px;
    height: 20px;
    accent-color: var(--primary);
  }

  .switch-row i {
    color: var(--text-2);
    font-size: 13px;
    font-style: normal;
  }

  .radio-list {
    display: grid;
    gap: 8px;
  }

  .radio-list button {
    display: flex;
    min-height: 34px;
    align-items: center;
    gap: 10px;
    border: 0;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    text-align: left;
  }

  .radio-list button span {
    width: 18px;
    height: 18px;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: #f7f8fa;
    box-shadow: inset 0 0 0 4px #fff;
  }

  .radio-list button.active {
    color: var(--primary);
    font-weight: 650;
  }

  .radio-list button.active span {
    border-color: var(--primary);
    background: var(--primary);
  }

  .stub-input {
    display: inline-flex;
    align-items: center;
    width: 100%;
    min-height: 38px;
    padding: 8px 12px;
    border: 1px dashed var(--border);
    border-radius: 6px;
    background: #fafbfc;
    color: var(--text-3);
    font-size: 13px;
  }

  small {
    display: block;
    margin-top: 6px;
    color: var(--text-3);
    font-size: 11px;
    line-height: 1.5;
  }

  small.error {
    color: var(--error);
  }

  b {
    color: var(--error);
  }

  .muted-hint {
    display: inline-block;
    padding: 8px 0;
    color: var(--text-3);
    font-size: 12px;
  }
</style>
