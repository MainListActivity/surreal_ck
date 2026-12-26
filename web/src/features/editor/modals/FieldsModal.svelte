<script lang="ts">
  import { localeTag } from "../../../lib/i18n/locale";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { isCreditorSubjectType, professionalEntryOptions, professionalOptionLabel } from "../../../lib/professional-field-label";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import { SelectMenu } from "$lib/components/ui/select/index.js";
  import DatePicker from "../../../components/DatePicker.svelte";
  import { canWriteSharedStructure as canWriteSharedStructureFn } from "../../../lib/permissions.svelte";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import { listReferenceTargets } from "../../../lib/reference-cache";
  import { getSurreal } from "../../../lib/surreal";
  import { trackKeyboardViewport } from "../../../lib/keyboard-viewport";
  import { editorUi, NEW_FIELD_KEY } from "../lib/editor-ui.svelte";
  import { runEditorMutation } from "../lib/editor-structure.svelte";
  import { isCalendarFormatChange, onlyCalendarFormatChanged, type CalendarFormatPreview } from "../../../lib/date-format-preview";
  import { getFieldTypeMeta } from "../lib/field-type-meta";
  import {
    buildGridFieldDraft,
    GRID_FIELD_TYPE_OPTIONS,
    commitGridFieldDraft,
  } from "@surreal-ck/shared/field-schema";
  import type { GridFieldDraft } from "@surreal-ck/shared/field-schema";
  import {
    DATE_FORMAT_PRESETS,
    DEFAULT_DATE_FORMAT,
    formatDateValue,
    isCalendarDateFormat,
  } from "@surreal-ck/shared/date-format";
  import type { GridColumnDef, ReferenceTargetOption } from "@surreal-ck/shared/dto";

  const copy = $derived($editorCatalog.messages);

  const fieldTypeOptions = $derived(GRID_FIELD_TYPE_OPTIONS.map((opt) => ({
    value: opt.value,
    ...getFieldTypeMeta(opt.value, copy),
  })));

  const dateFormatOptions = $derived([
    ...DATE_FORMAT_PRESETS.map((preset) => ({
      value: preset.value,
      label: `${preset.hasTime ? copy.dateTimeFormat : copy.calendarDateFormat}: ${preset.label} (${preset.value})`,
    })),
    { value: "__custom__", label: copy.custom },
  ]);

  let draftError = $state<string | null>(null);
  let calendarPreview = $state<CalendarFormatPreview | null>(null);
  let calendarPreviewLoading = $state(false);
  let calendarPreviewPage = $state(0);
  const calendarPreviewPageSize = 20;

  let fieldDraft = $state<GridFieldDraft | null>(null);
  let dateFormatMode = $state<"preset" | "custom">("preset");
  let referenceTargets = $state<ReferenceTargetOption[]>([]);
  let referenceTargetsLoaded = $state(false);
  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());
  const fieldKey = $derived(editorUi.editingFieldKey);
  const addingField = $derived(fieldKey === NEW_FIELD_KEY);
  const activeTableName = $derived(editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId)?.tableName);
  const professionalSubject = $derived(!addingField && isCreditorSubjectType(activeTableName, fieldDraft?.key));
  const subjectChoices = $derived(professionalSubject ? professionalEntryOptions(activeTableName, "subject_type", undefined) : []);
  const formulaSources = $derived(editorStore.columns.filter((column) =>
    column.key !== fieldKey && (column.fieldType === "number" || column.fieldType === "decimal")));
  const formulaExample = "1 + 2";
  /** 用户在原字段就是 reference 时不允许换目标表，避免破坏已写入数据。 */
  const referenceTargetLocked = $derived<boolean>(
    !!editorStore.columns.find((col) => col.key === fieldKey && col.fieldType === "reference" && col.referenceTable),
  );

  // 可见性由 editorUi.editingFieldKey 单向驱动；用户关闭（Escape / 外点 / 关闭按钮）
  // 经 onOpenChange 回流到 store，焦点陷阱 / scroll-lock / aria 交给 bits-ui Dialog。
  let open = $state(false);
  let dialog = $state<HTMLElement | null>(null);
  let fieldCard = $state<HTMLDivElement>();
  $effect(() => {
    if (dialog) return trackKeyboardViewport(dialog)?.destroy;
  });
  $effect(() => {
    const panel = dialog;
    const card = fieldCard;
    if (!panel || !card) return;
    const observer = new ResizeObserver(() => {
      if (panel.style.getPropertyValue("--keyboard-viewport-height") && card.contains(document.activeElement)) {
        document.activeElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
    observer.observe(card);
    return () => observer.disconnect();
  });
  $effect(() => {
    open = fieldKey !== null;
  });

  function handleOpenChange(next: boolean) {
    if (!next) close();
  }

  /** 直连枚举可引用目标（替代 legacy appApi.listReferenceTargets），惰性加载一次。 */
  async function loadReferenceTargetsIfNeeded() {
    if (referenceTargetsLoaded) return;
    try {
      referenceTargets = await listReferenceTargets(getSurreal());
      referenceTargetsLoaded = true;
    } catch {
      // 加载失败保持未加载态；下次进入 reference 类型时重试。
    }
  }

  $effect(() => {
    if (fieldDraft?.fieldType === "reference") {
      void loadReferenceTargetsIfNeeded();
    }
  });

  const selectedReferenceTarget = $derived.by<ReferenceTargetOption | undefined>(() => {
    const draft = fieldDraft;
    if (!draft?.referenceTable) return undefined;
    return referenceTargets.find((t) => t.table === draft.referenceTable);
  });

  $effect(() => {
    if (fieldKey === null) return;
    const source = addingField ? editorStore.newField() : editorStore.columns.find((col) => col.key === fieldKey);
    if (!source) {
      editorUi.closeFieldEditor();
      return;
    }

    const nextDraft = buildGridFieldDraft(source);
    const isPreset = DATE_FORMAT_PRESETS.some((preset) => preset.value === nextDraft.dateFormat);
    fieldDraft = nextDraft;
    dateFormatMode = isPreset ? "preset" : "custom";
    draftError = null;
  });

  function selectDateFormatPreset(value: string) {
    if (!fieldDraft) return;
    if (value === "__custom__") {
      dateFormatMode = "custom";
      return;
    }
    dateFormatMode = "preset";
    fieldDraft.dateFormat = value;
  }

  function updateDateConstraint(target: "minDate" | "maxDate", next: Date | null) {
    if (!fieldDraft) return;
    fieldDraft.constraints[target] = next ? next.toISOString() : undefined;
  }

  function cancelCalendarPreview() {
    editorStore.clearCalendarFormatPreview();
    calendarPreview = null;
    calendarPreviewPage = 0;
  }

  function close() {
    cancelCalendarPreview();
    editorUi.closeFieldEditor();
  }

  async function confirmCalendarPreview() {
    const preview = calendarPreview;
    if (!preview || !canWriteSharedStructure || editorStore.saving) return;
    const ok = await runEditorMutation(() => editorStore.confirmCalendarFormat(preview.token));
    if (ok) close();
    else { cancelCalendarPreview(); draftError = editorStore.saveError || copy.calendarFormatConfirmFailed; }
  }

  async function save() {
    if (!canWriteSharedStructure || !fieldDraft || fieldKey === null) return;

    let updatedField: GridColumnDef;
    try {
      updatedField = commitGridFieldDraft(fieldDraft, true);
      draftError = null;
    } catch (err) {
      draftError = $editorCatalog.language === "zh" ? (err instanceof Error ? err.message : String(err)) : copy.fieldValidationFailed;
      return;
    }

    const before = editorStore.columns.find((column) => column.key === fieldKey);
    if (!addingField && before && isCalendarFormatChange(before, updatedField)) {
      if (!onlyCalendarFormatChanged(before, updatedField)) {
        draftError = copy.calendarFormatOnly;
        return;
      }
      const key = fieldKey, sheet = editorStore.activeSheetId;
      calendarPreviewLoading = true;
      try {
        const preview = await editorStore.planCalendarFormat(key, updatedField.dateFormat!);
        if (fieldKey !== key || editorStore.activeSheetId !== sheet) return;
        if (!preview) { draftError = editorStore.saveError || copy.calendarFormatPreviewFailed; return; }
        calendarPreviewPage = 0;
        calendarPreview = preview;
      } finally { calendarPreviewLoading = false; }
      return;
    }
    const nextColumns = editorStore.columns.map((column) => column.key === fieldKey ? updatedField : column);
    const ok = await runEditorMutation(() =>
      addingField ? editorStore.addField(updatedField) : editorStore.updateFields(nextColumns));
    if (ok) close();
  }

  async function removeField() {
    if (!canWriteSharedStructure || fieldKey === null) return;
    if (editorStore.columns.length <= 1) {
      draftError = copy.keepOneField;
      return;
    }

    const plan = await editorStore.planFieldRemoval(fieldKey);
    if (!plan) {
      draftError = $editorCatalog.language === "zh" ? editorStore.saveError : copy.saveFailed;
      return;
    }
    if (plan.blockers.length) {
      draftError = copy.fieldDependencies(plan.blockers.map((item) => item.label).join($editorCatalog.language === "zh" ? "、" : ", "));
      return;
    }
    const impact = plan.affectedRecordCount > 0
      ? copy.deleteFieldRecords(plan.affectedRecordCount, plan.fieldLabel)
      : copy.deleteFieldWarning(plan.fieldLabel);
    if (!globalThis.confirm(copy.cannotUndo(impact))) return;
    const ok = await runEditorMutation(() => editorStore.confirmFieldRemoval(plan.token));
    if (ok) close();
    else draftError = $editorCatalog.language === "zh" ? editorStore.saveError : copy.saveFailed;
  }

  function selectReferenceTarget(table: string) {
    const draft = fieldDraft;
    if (!draft) return;
    const target = referenceTargets.find((t) => t.table === table);
    draft.referenceTable = target?.table;
    draft.referenceSheetId = target?.sheetId;
    // 切换目标表时，若原 displayKey 在新目标里不存在则清掉。
    if (target && draft.referenceDisplayKey
        && !target.displayKeys.some((k) => k.key === draft.referenceDisplayKey)) {
      draft.referenceDisplayKey = undefined;
    }
  }

  function getFieldTypeLabel(fieldType: GridColumnDef["fieldType"]) {
    return fieldTypeOptions.find((option) => option.value === fieldType)?.label ?? fieldType;
  }

  function hasRules(field: GridFieldDraft) {
    return field.fieldType !== "checkbox" && field.fieldType !== "formula";
  }

  function targetGroupLabel(target: ReferenceTargetOption): string {
    return target.workbookName ? `${target.workbookName} · ${target.sheetName ?? ""}` : copy.systemObject;
  }
</script>

<Dialog.Root bind:open onOpenChange={handleOpenChange}>
  <Dialog.Content bind:ref={dialog} closeLabel={copy.close} lang={localeTag($editorCatalog.language)} class="field-modal">
    {#if fieldDraft}
      {@const FieldTypeIcon = getFieldTypeMeta(fieldDraft.fieldType).icon}
      <Dialog.Header>
        <Dialog.Title>{addingField ? copy.addField : copy.fieldSettings}</Dialog.Title>
        <Dialog.Description>{copy.fieldSettingsDescription}</Dialog.Description>
      </Dialog.Header>

      {#if calendarPreview}
        <section class="calendar-preview" aria-label={copy.calendarFormatPreview}>
          <h3>{copy.calendarFormatPreview} · {calendarPreview.fieldLabel}</h3>
          <p role="note">{copy.calendarFormatExplanation}</p>
          <p>{copy.calendarFormatTotal} {calendarPreview.total} · {copy.calendarFormatCanonical} {calendarPreview.canonical} · {copy.calendarDateReview} {calendarPreview.review} · {copy.calendarFormatEmpty} {calendarPreview.empty}</p>
          {#if calendarPreview.rows.length}
            <div class="calendar-preview-table">
              <table><thead><tr><th>{copy.calendarFormatOriginal}</th><th>{copy.calendarFormatCandidate}</th><th>{copy.calendarFormatAfter}</th></tr></thead>
                <tbody>{#each calendarPreview.rows.slice(calendarPreviewPage * calendarPreviewPageSize, (calendarPreviewPage + 1) * calendarPreviewPageSize) as row (row.recordId)}
                  <tr><td>{row.original}</td><td>{row.candidate}</td><td>{row.review ? "[" + copy.calendarDateReview + "] " : ""}{row.display}</td></tr>
                {/each}</tbody></table>
            </div>
            <div class="calendar-preview-pages">
              <button type="button" disabled={calendarPreviewPage === 0} onclick={() => calendarPreviewPage--}>{copy.calendarFormatPrevious}</button>
              <span>{calendarPreviewPage + 1} / {Math.ceil(calendarPreview.rows.length / calendarPreviewPageSize)}</span>
              <button type="button" disabled={(calendarPreviewPage + 1) * calendarPreviewPageSize >= calendarPreview.rows.length} onclick={() => calendarPreviewPage++}>{copy.calendarFormatNext}</button>
            </div>
          {/if}
        </section>
      {:else}
      <div class="field-card" bind:this={fieldCard}>
        <div class="field-head">
          <div class="field-title">
            <span class="field-index">{copy.currentField}</span>
            <strong>{fieldDraft.label || copy.untitledField}</strong>
            <div class="field-badges">
              <span class="type-badge">
                <FieldTypeIcon size={12} />
                {getFieldTypeLabel(fieldDraft.fieldType)}
              </span>
              {#if fieldDraft.required}
                <span class="required-badge">{copy.required}</span>
              {/if}
            </div>
          </div>
          {#if !addingField}
            <button
              class="danger-link"
              onclick={removeField}
              disabled={!canWriteSharedStructure || editorStore.columns.length <= 1 || editorStore.saving}
            >
              {copy.deleteField}
            </button>
          {/if}
        </div>

        <div class="field-grid base-grid">
          <label class="span-2">
            <span>{copy.fieldName}</span>
            <input bind:value={fieldDraft.label} placeholder={copy.displayName} />
          </label>
          <label class="span-2">
            <span>{copy.identifier}</span>
            <input bind:value={fieldDraft.key} placeholder="field_key" disabled title={copy.immutableFieldKey} />
          </label>
          <label>
            <span>{copy.type}</span>
            <SelectMenu
              value={fieldDraft.fieldType}
              options={[...fieldTypeOptions]}
              ariaLabel={copy.fieldType}
              onChange={(next) => {
                if (!fieldDraft) return;
                fieldDraft.fieldType = next;
                if (next === "formula") fieldDraft.formula ??= formulaExample;
              }}
            />
          </label>
          {#if fieldDraft.fieldType === "formula"}
            <label class="span-2">
              <span>{copy.formula}</span>
              <input type="text" bind:value={fieldDraft.formula} placeholder={formulaExample} />
              <small class="field-note">{copy.formulaFieldNote}</small>
            </label>
            {#if formulaSources.length}
              <div class="span-2 field-note">
                {copy.formulaSupport}
                {#each formulaSources as source (source.key)}
                  <div>{source.label} · <code>{source.key}</code></div>
                {/each}
              </div>
            {/if}
          {:else}
            <div class="toggle-card">
              <span>{copy.validation}</span>
              <label class="switch-row">
                <input type="checkbox" bind:checked={fieldDraft.required} />
                <span>{copy.requiredField}</span>
              </label>
            </div>
          {/if}
        </div>

        {#if hasRules(fieldDraft)}
          <div class="constraints">
            <div class="section-head">
              <strong>{copy.fieldConstraints}</strong>
              <span>{copy.fieldConstraintsHint}</span>
            </div>

            {#if fieldDraft.fieldType === "text"}
              <div class="field-grid rule-grid">
                <label>
                  <span>{copy.minLength}</span>
                  <input type="number" min="0" bind:value={fieldDraft.constraints.minLength} />
                </label>
                <label>
                  <span>{copy.maxLength}</span>
                  <input type="number" min="0" bind:value={fieldDraft.constraints.maxLength} />
                </label>
              </div>
            {/if}

            {#if fieldDraft.fieldType === "single_select"}
              <div class="field-grid rule-grid">
                <label class="span-2">
                  <span>{copy.options}</span>
                  {#if professionalSubject}
                    <!-- 只展示录入名单；保留草稿原始枚举以便保存其他字段属性，不改动历史选项。 -->
                    <textarea readonly rows="2" aria-label={copy.options} value={subjectChoices.map((option) => professionalOptionLabel(activeTableName, "subject_type", option, $editorCatalog.language)).join("\n")}></textarea>
                    <small class="options-hint">{copy.fieldHints.options(subjectChoices.length)}</small>
                    <small class="options-hint">{copy.creditorSubjectOptionsHint}</small>
                  {:else}
                    <textarea bind:value={fieldDraft.optionsText} rows="4" placeholder={copy.exampleOptions}></textarea>
                  {/if}
                </label>
                <label>
                  <span>{copy.optionMaxLength}</span>
                  <input type="number" min="0" bind:value={fieldDraft.constraints.maxLength} />
                </label>
              </div>
            {/if}

            {#if fieldDraft.fieldType === "number" || fieldDraft.fieldType === "decimal"}
              <div class="field-grid rule-grid">
                <label>
                  <span>{copy.minValue}</span>
                  <input type="number" bind:value={fieldDraft.constraints.min} />
                </label>
                <label>
                  <span>{copy.maxValue}</span>
                  <input type="number" bind:value={fieldDraft.constraints.max} />
                </label>
                <label>
                  <span>{copy.step}</span>
                  <input type="number" min="0" step="any" bind:value={fieldDraft.constraints.step} />
                </label>
              </div>
            {/if}

            {#if fieldDraft.fieldType === "reference"}
              <div class="field-grid rule-grid">
                <label class="span-2">
                  <span>{copy.referenceTarget}</span>
                  {#if referenceTargetLocked}
                    <input type="text" disabled value={selectedReferenceTarget?.label ?? fieldDraft.referenceTable ?? ""} />
                    <small class="hint">{copy.immutableReferenceTarget}</small>
                  {:else}
                    <SelectMenu
                      value={fieldDraft.referenceTable ?? ""}
                      options={[
                        { value: "", label: copy.selectTarget },
                        ...referenceTargets.map((t) => ({
                          value: t.table,
                          label: `${targetGroupLabel(t)} → ${t.label}`,
                        })),
                      ]}
                      ariaLabel={copy.referenceTarget}
                      onChange={selectReferenceTarget}
                    />
                    {#if !referenceTargetsLoaded}
                      <small class="hint">{copy.loadingReferenceTargets}</small>
                    {/if}
                  {/if}
                </label>
                {#if selectedReferenceTarget}
                  <label>
                    <span>{copy.displayField}</span>
                    <SelectMenu
                      value={fieldDraft.referenceDisplayKey ?? ""}
                      options={[
                        { value: "", label: copy.defaultDisplayField },
                        ...selectedReferenceTarget.displayKeys.map((k) => ({
                          value: k.key,
                          label: `${k.label}（${k.key}）`,
                        })),
                      ]}
                      ariaLabel={copy.displayField}
                      onChange={(next) => {
                        if (fieldDraft) fieldDraft.referenceDisplayKey = next || undefined;
                      }}
                    />
                  </label>
                {/if}
                <div class="toggle-card">
                  <span>{copy.multipleValues}</span>
                  <label class="switch-row">
                    <input
                      type="checkbox"
                      bind:checked={fieldDraft.referenceMultiple}
                      disabled={referenceTargetLocked}
                    />
                    <span>{copy.allowMultipleRecords}</span>
                  </label>
                </div>
              </div>
            {/if}

            {#if fieldDraft.fieldType === "date"}
              <div class="field-grid rule-grid">
                <label class="span-2">
                  <span>{copy.displayFormat}</span>
                  <SelectMenu
                    value={dateFormatMode === "custom" ? "__custom__" : fieldDraft.dateFormat ?? DEFAULT_DATE_FORMAT}
                    options={dateFormatOptions}
                    ariaLabel={copy.dateDisplayFormat}
                    onChange={selectDateFormatPreset}
                  />
                </label>
                {#if dateFormatMode === "custom"}
                  <label class="span-2">
                    <span>{copy.customFormat}</span>
                    <input
                      type="text"
                      placeholder="YYYY-MM-DD HH:mm:ss"
                      bind:value={fieldDraft.dateFormat}
                    />
                    <small class="hint">
                      {copy.previewPrefix}{formatDateValue(isCalendarDateFormat(fieldDraft.dateFormat) ? new Date(new Date().setUTCHours(0, 0, 0, 0)) : new Date(), fieldDraft.dateFormat) || copy.invalidFormat}
                    </small>
                  </label>
                {/if}
                <label>
                  <span>{copy.earliestDate}</span>
                  <DatePicker
                    value={fieldDraft.constraints.minDate}
                    dateFormat={fieldDraft.dateFormat}
                    fullWidth
                    placeholder={copy.noLimit}
                    onChange={(next) => updateDateConstraint("minDate", next)}
                  />
                </label>
                <label>
                  <span>{copy.latestDate}</span>
                  <DatePicker
                    value={fieldDraft.constraints.maxDate}
                    dateFormat={fieldDraft.dateFormat}
                    fullWidth
                    placeholder={copy.noLimit}
                    onChange={(next) => updateDateConstraint("maxDate", next)}
                  />
                </label>
              </div>
            {/if}
          </div>
        {/if}
      </div>

      {/if}

      <footer>
        {#if calendarPreviewLoading}<span role="status">{copy.calendarFormatLoading}</span>{/if}
        {#if draftError}
          <span class="modal-error">{draftError}</span>
        {:else if editorStore.saveError}
          <span class="modal-error">{$editorCatalog.language === "zh" ? editorStore.saveError : copy.saveFailed}</span>
        {/if}
        {#if calendarPreview}
          <button class="secondary-btn" onclick={cancelCalendarPreview} disabled={editorStore.saving}>{copy.calendarFormatBack}</button>
          <button class="primary-btn" onclick={confirmCalendarPreview} disabled={!canWriteSharedStructure || editorStore.saving}>{copy.calendarFormatConfirm}</button>
        {:else}
          <button class="secondary-btn" onclick={close}>{copy.cancel}</button>
          <button class="primary-btn" onclick={save} disabled={!canWriteSharedStructure || editorStore.saving || calendarPreviewLoading}>{copy.saveField}</button>
        {/if}
      </footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<style>
  .calendar-preview { padding: 12px 18px; font-size: 13px; overflow-wrap: anywhere; }
  .calendar-preview-table { max-height: 320px; overflow: auto; }
  .calendar-preview-table table { width: 100%; border-collapse: collapse; }
  .calendar-preview-table th, .calendar-preview-table td { text-align: left; padding: 6px; border-bottom: 1px solid var(--border); }
  .calendar-preview-pages { display: flex; align-items: center; justify-content: space-between; margin-top: 10px; }

  :global(.field-modal) {
    width: min(720px, calc(100vw - 32px));
    max-width: min(720px, calc(100vw - 32px));
    top: var(--keyboard-viewport-center, 50%);
    max-height: calc(var(--keyboard-viewport-height, 100dvh) - 2rem);
    grid-template-rows: auto minmax(0, 1fr) auto;
  }

  .field-card {
    display: grid;
    gap: 16px;
    max-height: calc(90vh - 200px);
    overflow: auto;
  }

  .field-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
  }

  .field-title {
    display: grid;
    gap: 6px;
    min-width: 0;
  }

  .field-index {
    color: var(--text-3);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: .04em;
    text-transform: uppercase;
  }

  .field-title strong {
    color: var(--text-1);
    font-size: 15px;
    line-height: 1.3;
  }

  .field-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .type-badge,
  .required-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 24px;
    padding: 0 10px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
  }

  .type-badge {
    background: #eef3ff;
    color: #3156b8;
  }

  .required-badge {
    background: #fff4e8;
    color: #b86a1d;
  }

  .danger-link {
    display: inline-flex;
    align-items: center;
    height: 32px;
    padding: 0 12px;
    border: 0;
    border-radius: 8px;
    background: #fff1f0;
    color: var(--error);
    font-size: 12px;
    font-weight: 600;
  }

  .danger-link:disabled {
    opacity: .45;
    cursor: not-allowed;
  }

  .field-grid {
    display: grid;
    gap: 12px;
  }

  .base-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .rule-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .span-2 {
    grid-column: span 2;
  }

  label,
  .toggle-card {
    display: grid;
    gap: 6px;
  }

  label > span,
  .toggle-card > span {
    color: var(--text-3);
    font-size: 11px;
    font-weight: 600;
  }

  .toggle-card {
    align-content: start;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--soft);
  }

  .switch-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 22px;
    color: var(--text-1);
    font-size: 13px;
  }

  .switch-row input {
    width: 16px;
    height: 16px;
    margin: 0;
  }

  .constraints {
    display: grid;
    gap: 12px;
    padding: 14px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: #fafbfd;
  }

  .section-head {
    display: grid;
    gap: 4px;
  }

  .section-head strong {
    color: var(--text-1);
    font-size: 13px;
  }

  .section-head span {
    color: var(--text-3);
    font-size: 11px;
    line-height: 1.5;
  }

  input {
    width: 100%;
    height: 40px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    outline: none;
    color: var(--text-1);
    font-size: 13px;
    background: var(--surface);
  }

  textarea {
    width: 100%;
    min-height: 96px;
    resize: vertical;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    outline: none;
    color: var(--text-1);
    font-size: 13px;
    font-family: inherit;
    background: var(--surface);
  }

  .options-hint {
    color: var(--text-3);
    font-size: 11px;
    line-height: 1.5;
  }

  @media (pointer: coarse) {
    input, textarea { font-size: 16px; }
  }

  input:focus,
  textarea:focus {
    border-color: #8db3ff;
    box-shadow: 0 0 0 3px rgba(22, 100, 255, .12);
  }

  footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }

  footer .secondary-btn,
  footer .primary-btn {
    height: 36px;
    padding: 0 18px;
  }

  .modal-error {
    margin-right: auto;
    color: var(--error);
    font-size: 12px;
  }

  .field-note {
    color: var(--text-3);
    font-size: 11px;
    line-height: 1.45;
  }

  .hint {
    display: block;
    margin-top: 6px;
    color: var(--text-3);
    font-size: 11px;
    line-height: 1.5;
  }

  @media (max-width: 720px) {
    .field-head,
    footer {
      align-items: stretch;
      flex-direction: column;
    }

    .base-grid,
    .rule-grid {
      grid-template-columns: 1fr 1fr;
    }
  }

  @media (max-width: 560px) {
    .base-grid,
    .rule-grid {
      grid-template-columns: 1fr;
    }

    .span-2 {
      grid-column: auto;
    }
  }
  @media (max-width: 960px) {
    :global(.field-modal) { max-height: calc(var(--keyboard-viewport-height, 100dvh) - 24px); overflow-y: auto; }
    :global(.field-modal button), .switch-row { min-height: 40px; min-width: 40px; }
    :global(.field-modal [data-slot="dialog-header"]) { padding-right: 36px; }
    .field-card { max-height: calc(100dvh - 300px); }
  }
</style>
