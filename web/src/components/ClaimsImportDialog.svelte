<script lang="ts">
  import { writeIssueText } from "../lib/write-issue";
  import { dateImportHasTime, dateImportTimeHint } from "../lib/date-import-preview";
  import { localeTag } from "../lib/i18n/locale";
  import { claimsImportCatalog } from "../lib/i18n/claims-import";
  import { handleOverlayClick, modalDialog } from "../lib/modal-dialog";
  import { Download, FileSpreadsheet, Upload, X } from "@lucide/svelte";
  import {
    buildRosterXlsx,
    describeClaimsFieldSpec,
    detectClaimsFieldMapping,
    ensureClaimsWorkbook,
    importCreditorRoster,
    importEnterpriseLedger,
    LEDGER_FIELD_SPEC,
    LEDGER_TEMPLATE_PATH,
    ROSTER_FIELD_SPEC,
    ROSTER_TEMPLATE_PATH,
    type ClaimsFieldMapping,
    type ClaimsImportWriteResult,
    type ClaimsMappingDetection,
    parseLedgerWorkbook,
    parseRosterWorkbook,
  } from "../lib/claims-excel-import";
  import { getSurreal } from "../lib/surreal";
  import { listLedgerSheets, readSheetAsCsv, type LedgerSheetOption } from "../lib/claims-sheet-source";
  import { untrack } from "svelte";
  import { workbooksStore } from "../lib/workbooks.svelte";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";

  const importCopy = $derived($claimsImportCatalog.messages);
  const language = $derived($claimsImportCatalog.language);

  let {
    workspaceSlug,
    onclose,
    onopen,
    onupdated,
    layout = "modal",
  }: {
    workspaceSlug: string;
    layout?: "modal" | "page";
    onclose?: () => void;
    onopen?: (workbookId: string) => void;
    onupdated?: () => void;
  } = $props();

  type ImportKind = "roster" | "ledger";

  /** 待确认的导入文件：解析结果 + 建议映射 + 用户选择。 */
  type PendingImport = {
    kind: ImportKind;
    fileName: string;
    data: ArrayBuffer;
    /** 源文件表头，按列顺序。 */
    headers: string[];
    hasTime: boolean;
    detection: ClaimsMappingDetection;
    /** 源列下标 → 官方字段 key（null 表示忽略该列）。 */
    choice: Record<number, string | null>;
  };

  let rosterInput = $state<HTMLInputElement>();
  let ledgerInput = $state<HTMLInputElement>();
  let busy = $state(false);
  let downloadingRoster = $state(false);
  let error = $state<string | null>(null);
  let lastResult = $state<ClaimsImportWriteResult | null>(null);
  const unconfirmed = $derived(lastResult?.writeIssue?.code === "unconfirmed");
  let lastKind = $state<ImportKind | null>(null);
  let pending = $state<PendingImport | null>(null);
  let mappingError = $state<string | null>(null);
  let ledgerSheets = $state<LedgerSheetOption[]>([]);
  let sourceSheetId = $state("");
  let sheetsLoadedForDb = $state("");
  let sheetsLoading = $state(false);
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");

  $effect(() => {
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      if (sheetsLoadedForDb === db || sheetsLoading) return;
      sheetsLoading = true;
      // 台账表列表只用于「从台账表带入名册」；读取失败时保留文件导入，不打断弹窗，并在连接恢复后重试。
      listLedgerSheets(getSurreal())
        .then((sheets) => {
          if (workspaceDb !== db) return;
          ledgerSheets = sheets;
          sourceSheetId = sheets.find((sheet) => /债权人/u.test(sheet.label))?.id ?? sheets[0]?.id ?? "";
          sheetsLoadedForDb = db;
        })
        .catch((cause: unknown) => console.warn(importCopy.listFailed, cause))
        .finally(() => { sheetsLoading = false; });
    });
  });

  function fieldLabel(key: string) {
    return importCopy.fieldLabels[key] ?? key;
  }

  function fieldRequirements(spec: typeof ROSTER_FIELD_SPEC) {
    if (language === "zh") return describeClaimsFieldSpec(spec);
    return Object.keys(spec.labels).map((field) => fieldLabel(field) + (spec.required.includes(field) ? importCopy.fieldRequired : "")).join(" / ");
  }

  const rosterFields = $derived(Object.keys(ROSTER_FIELD_SPEC.labels).map((key) => [key, fieldLabel(key)] as const));
  const ledgerFields = $derived(Object.keys(LEDGER_FIELD_SPEC.labels).map((key) => [key, fieldLabel(key)] as const));
  const pendingFields = $derived(
    pending?.kind === "ledger" ? ledgerFields : rosterFields,
  );
  const pendingSpec = $derived(pending?.kind === "ledger" ? LEDGER_FIELD_SPEC : ROSTER_FIELD_SPEC);
  const inferSubjectType = $derived(pending?.kind === "roster" && !Object.values(pending.choice).includes("subject_type"));
  const fileAccept = ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.csv,text/csv";

  async function downloadEnglishRoster() {
    if (downloadingRoster) return;
    downloadingRoster = true;
    try {
      const data = await buildRosterXlsx([
        ["Organization", "Example organization", "EXAMPLE-ORG-001", "Example contact", "example@example.invalid"],
        ["Person", "Example person", "EXAMPLE-PERSON-001", "", ""],
      ], "en");
      const url = URL.createObjectURL(new Blob([data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "creditor-roster.xlsx";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      error = importCopy.readFailed;
    } finally {
      downloadingRoster = false;
    }
  }

  /** 解析文件并给出建议映射；不直接导入，先让用户确认列映射。 */
  async function prepareImport(kind: ImportKind, file: File | undefined) {
    if (!file || busy || unconfirmed) return;
    try {
      await prepareSource(kind, file.name, () => file.arrayBuffer());
    } finally {
      if (kind === "roster" && rosterInput) rosterInput.value = "";
      if (kind === "ledger" && ledgerInput) ledgerInput.value = "";
    }
  }

  /** 把台账表的行转成 CSV，走与上传文件完全相同的映射确认与校验流程。 */
  async function prepareFromSheet() {
    const sheet = ledgerSheets.find((item) => item.id === sourceSheetId);
    if (!sheet || busy || unconfirmed) return;
    busy = true;
    try {
      const title = [sheet.workbookName, sheet.label].filter(Boolean).join(" / ");
      await prepareSource("roster", importCopy.sheetTitle(title), async () => {
        const { data, rowCount } = await readSheetAsCsv(getSurreal(), sheet);
        return rowCount ? data : null;
      }, sheet.label);
    } finally {
      busy = false;
    }
  }

  async function prepareSource(kind: ImportKind, fileName: string, load: () => Promise<ArrayBuffer | null>, sheetLabel?: string) {
    error = null;
    lastResult = null;
    mappingError = null;
    pending = null;
    try {
      const data = await load();
      if (data === null) {
        error = importCopy.emptySheet(sheetLabel ?? fileName);
        return;
      }
      const rows = kind === "roster" ? await parseRosterWorkbook(data) : await parseLedgerWorkbook(data);
      const headers = rows[0] ?? [];
      if (!headers.length || headers.every((cell) => !cell.trim())) {
        error = importCopy.noHeaders;
        return;
      }
      const detection = detectClaimsFieldMapping(
        headers,
        kind === "roster" ? ROSTER_FIELD_SPEC : LEDGER_FIELD_SPEC,
      );
      const choice: Record<number, string | null> = {};
      detection.sourceTargets.forEach((field, index) => {
        choice[index] = field;
      });
      pending = { kind, fileName, data, headers, hasTime: dateImportHasTime(rows.slice(1)), detection, choice };
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : importCopy.readFailed;
    }
  }

  /** 用户确认后的列映射；同一官方字段被选两次时报错。 */
  function confirmedMapping(item: PendingImport): ClaimsFieldMapping | null {
    const columns: Record<string, number> = {};
    for (const [index, field] of Object.entries(item.choice)) {
      if (!field) continue;
      if (columns[field] !== undefined) {
        mappingError = `${importCopy.fieldPrefix}${fieldLabel(field)}${importCopy.duplicateMapping}`;
        return null;
      }
      columns[field] = Number(index);
    }
    const missing = pendingSpec.required.filter((field) => columns[field] === undefined);
    if (missing.length) {
      mappingError = importCopy.missingFields(missing.map(fieldLabel));
      return null;
    }
    mappingError = null;
    return { columns };
  }

  async function confirmImport() {
    if (!pending || busy || unconfirmed) return;
    const mapping = confirmedMapping(pending);
    if (!mapping) return;
    const item = pending;
    busy = true;
    error = null;
    lastResult = null;
    lastKind = item.kind;
    pending = null;
    try {
      const conn = getSurreal();
      const options = { mapping, ensureWorkbook: () => ensureClaimsWorkbook(workspaceSlug) };
      const result = item.kind === "roster"
        ? await importCreditorRoster(conn, item.data, options)
        : await importEnterpriseLedger(conn, item.data, options);
      lastResult = result;
      await workbooksStore.load().catch(() => { error = importCopy.listFailed; });
      onupdated?.();
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : importCopy.writeFailed;
    } finally {
      busy = false;
    }
  }

  function cancelPending() {
    pending = null;
    mappingError = null;
  }

  function handleRosterChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    void prepareImport("roster", input.files?.[0]);
  }

  function handleLedgerChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    void prepareImport("ledger", input.files?.[0]);
  }
</script>

{#snippet content()}
    <header class="header">
      <div class="title-wrap">
        <FileSpreadsheet size={18} />
        <h2 id="claims-import-title">{importCopy.title}</h2>
      </div>
      {#if layout !== "page"}
        <button type="button" class="icon-btn" aria-label="{importCopy.close}" disabled={busy} onclick={() => onclose?.()}>
          <X size={16} />
        </button>
      {/if}
    </header>

    <p class="hint">
      {importCopy.help}
    </p>

    <section class="panel">
      <h3>{importCopy.requiredFields}</h3>
      <ul class="requirements">
        <li><strong>{importCopy.roster}</strong>{importCopy.separator}{fieldRequirements(ROSTER_FIELD_SPEC)}</li>
        <li><strong>{importCopy.ledger}</strong>{importCopy.separator}{fieldRequirements(LEDGER_FIELD_SPEC)}</li>
      </ul>
      <p class="requirements-note">
        {importCopy.headerHint}
      </p>
    </section>

    <section class="panel">
      <h3>{importCopy.roster}</h3>
      <div class="actions">
        {#if language === "en"}
          <button type="button" class="secondary" disabled={downloadingRoster} onclick={downloadEnglishRoster}>
            <Download size={14} />{importCopy.downloadRoster}
          </button>
        {:else}
          <a class="secondary" href={ROSTER_TEMPLATE_PATH} download="creditor-roster.xlsx">
            <Download size={14} />{importCopy.downloadRoster}
          </a>
        {/if}
        <input
          class="file-input"
          bind:this={rosterInput}
          type="file"
          accept={fileAccept}
          disabled={busy || unconfirmed}
          onchange={handleRosterChange}
        />
        <button type="button" class="primary" disabled={busy || unconfirmed} onclick={() => rosterInput?.click()}>
          <Upload size={14} />{busy && lastKind === "roster" ? importCopy.importing : importCopy.importRoster}
        </button>
      </div>
      {#if ledgerSheets.length}
        <div class="sheet-source">
          <label for="claims-roster-sheet">{importCopy.fromWorkspaceTable}</label>
          <div class="actions">
            <select id="claims-roster-sheet" bind:value={sourceSheetId} disabled={busy}>
              {#each ledgerSheets as sheet (sheet.id)}
                <option value={sheet.id}>{sheet.workbookName ? `${sheet.workbookName} / ` : ""}{sheet.label}</option>
              {/each}
            </select>
            <button type="button" class="secondary-btn" disabled={busy || unconfirmed || !sourceSheetId} onclick={() => void prepareFromSheet()}>
              <FileSpreadsheet size={14} />{importCopy.importFromTable}
            </button>
          </div>
          <p class="requirements-note">{importCopy.tableHint}</p>
        </div>
      {/if}
    </section>

    <section class="panel">
      <h3>{importCopy.ledger}</h3>
      <div class="actions">
        <a class="secondary" href={LEDGER_TEMPLATE_PATH} download="enterprise-ledger.xlsx">
          <Download size={14} />{importCopy.downloadLedger}
        </a>
        <input
          class="file-input"
          bind:this={ledgerInput}
          type="file"
          accept={fileAccept}
          disabled={busy || unconfirmed}
          onchange={handleLedgerChange}
        />
        <button type="button" class="primary" disabled={busy || unconfirmed} onclick={() => ledgerInput?.click()}>
          <Upload size={14} />{busy && lastKind === "ledger" ? importCopy.importing : importCopy.importLedger}
        </button>
      </div>
    </section>

    {#if pending}
      <section class="panel mapping">
        <h3>{importCopy.confirmMapping} {pending.kind === "roster" ? importCopy.roster : importCopy.ledger}</h3>
        <p class="requirements-note">
          {importCopy.source}{pending.fileName}{importCopy.mappingHint}
          {pending.detection.exact ? importCopy.matched : importCopy.unmatched}
        </p>
        {#if pending.hasTime}<p class="requirements-note" role="note">{dateImportTimeHint(language, true)}</p>{/if}
        <table class="mapping-table">
          <thead><tr><th>{importCopy.sourceColumn}</th><th>{importCopy.officialField}</th></tr></thead>
          <tbody>
            {#each Object.entries(pending.choice) as [index, field] (index)}
              <tr>
                <td>
                  {importCopy.column(Number(index) + 1)}
                  {#if pending.headers[Number(index)]}
                    <em class="source-header">{importCopy.quote(pending.headers[Number(index)]!)}</em>
                  {/if}
                </td>
                <td>
                  <select
                    value={field ?? ""}
                    onchange={(event) => {
                      const next = (event.currentTarget as HTMLSelectElement).value;
                      if (pending) pending.choice[Number(index)] = next || null;
                    }}
                  >
                    <option value="">{importCopy.ignoreColumn}</option>
                    {#each pendingFields as [key, label] (key)}
                      <option value={key}>{label}</option>
                    {/each}
                  </select>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        {#if pending.detection.ambiguous.length}
          <p class="requirements-note">{importCopy.ambiguousFields(pending.detection.ambiguous.map(fieldLabel))}</p>
        {/if}
        {#if pending.detection.unmapped.length}
          <p class="requirements-note">{importCopy.unrecognizedColumns(pending.detection.unmapped)}</p>
        {/if}
        {#if inferSubjectType}
          <p class="requirements-note">{importCopy.typeHint}</p>
        {/if}
        {#if mappingError}
          <p class="status error" role="alert">{mappingError}</p>
        {/if}
        <div class="actions">
          <button type="button" class="primary" disabled={busy || unconfirmed} onclick={() => void confirmImport()}>
            {importCopy.confirmImport}
          </button>
          <button type="button" class="secondary-btn" disabled={busy} onclick={cancelPending}>{importCopy.cancel}</button>
        </div>
      </section>
    {/if}

    {#if error}
      <div class="status error" role="alert">{error}</div>
    {/if}

    {#if lastResult}
      <div class="status" class:partial={lastResult.rejected.length > 0 || !!lastResult.writeIssue}>
        {importCopy.importSummary(lastResult.importedCount, lastResult.rejected.filter(row => !row.writeIssue).length)}
      </div>
      {#if lastResult.writeIssue}
        <p class="requirements-note" role="alert">{writeIssueText(lastResult.writeIssue, language)}</p>
        <p>{importCopy.writeOutcomeSummary(
          lastResult.rejected.filter(row => row.writeIssue && row.writeIssue.code !== "unconfirmed" && row.writeIssue.code !== "not-submitted").length,
          lastResult.outcomeUnknownCount ?? 0,
          lastResult.rejected.filter(row => row.writeIssue?.code === "not-submitted").length,
        )}</p>
      {/if}
      {#if lastResult.rejected.length > 0 && lastResult.importedCount > 0 && !lastResult.writeIssue}
        <p class="requirements-note">{importCopy.partialHint}</p>
      {/if}
      {#if lastResult.rejected.length}
        <ul class="rejects">
          {#each lastResult.rejected.slice(0, 20) as row}
            <li>{importCopy.row(row.rowNumber)} {fieldLabel(row.field)} · {row.writeIssue ? writeIssueText(row.writeIssue, language) : row.field === "subject_type" ? importCopy.invalidSubjectType : language === "zh" ? row.reason : importCopy.rejectedRow}</li>
          {/each}
          {#if lastResult.rejected.length > 20}
            <li>{importCopy.morePrefix} {lastResult.rejected.length} {importCopy.rejections}</li>
          {/if}
        </ul>
      {/if}
      {#if lastResult.workbookId}
        <button
          type="button"
          class="open-btn"
          disabled={busy}
          onclick={() => {
            onopen?.(lastResult!.workbookId!);
            onclose?.();
          }}
        >
          {importCopy.openReconcile}
        </button>
      {/if}
    {/if}
{/snippet}

{#if layout === "page"}
  <section class="dialog page-layout" aria-labelledby="claims-import-title" data-refresh-busy={busy} lang={localeTag(language)}>
    {@render content()}
  </section>
{:else}
<div class="overlay" role="presentation" onclick={(event) => handleOverlayClick(event, busy, onclose)}>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    use:modalDialog={{ onescape: () => !busy && onclose?.() }}
    aria-labelledby="claims-import-title" data-refresh-busy={busy} lang={localeTag(language)}
  >
    {@render content()}
  </div>
</div>
{/if}

<style>
  .dialog.page-layout {
    width: 100%;
    max-width: none;
    max-height: none;
    overflow: visible;
    box-shadow: none;
    border: 1px solid var(--border);
  }

  .overlay {
    position: fixed;
    inset: 0;
    background: rgba(15, 23, 42, 0.45);
    display: grid;
    place-items: center;
    z-index: 80;
    padding: 24px;
  }
  .dialog {
    width: min(620px, 100%);
    max-height: calc(100vh - 48px);
    overflow: auto;
    background: var(--surface);
    color: var(--text-1);
    border-radius: 16px;
    box-shadow: 0 24px 64px rgba(15, 23, 42, 0.28);
    padding: 20px 22px 22px;
    display: grid;
    gap: 14px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
  }
  h3 {
    margin: 0 0 10px;
    font-size: 13px;
    font-weight: 600;
  }
  .hint {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .panel {
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px 14px;
    background: var(--surface-2);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .file-input {
    display: none;
  }
  .requirements {
    margin: 0;
    padding-left: 18px;
    font-size: 12px;
    line-height: 1.6;
    color: var(--text-2);
  }
  .sheet-source {
    display: grid;
    gap: 6px;
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px dashed var(--border);
  }
  .sheet-source label { color: var(--text-2); font-size: 13px; font-weight: 600; }
  .sheet-source select {
    min-width: 0;
    flex: 1 1 14rem;
    height: 34px;
    padding: 0 10px;
    border: 1px solid var(--border-dark);
    border-radius: var(--radius-control);
    background: var(--surface-2);
    color: var(--text-1);
    font: inherit;
    font-size: 13px;
  }
  .sheet-source select:focus-visible { outline: none; border-color: var(--primary); box-shadow: var(--focus-ring); }
  .requirements-note {
    margin: 8px 0 0;
    font-size: 12px;
    line-height: 1.55;
    color: var(--text-3);
  }
  .mapping-table {
    width: 100%;
    margin-top: 8px;
    border-collapse: collapse;
    font-size: 12px;
  }
  .mapping-table th,
  .mapping-table td {
    padding: 5px 6px;
    border-bottom: 1px solid var(--border);
    text-align: left;
  }
  .mapping-table th {
    color: var(--text-3);
    font-weight: 600;
  }
  .source-header {
    color: var(--text-3);
    font-style: normal;
  }
  .mapping-table select {
    width: 100%;
    padding: 5px 6px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
  }
  a.secondary,
  button.primary,
  button.secondary-btn,
  button.open-btn,
  button.icon-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-radius: 8px;
    font-size: 13px;
    text-decoration: none;
    border: 1px solid transparent;
    cursor: pointer;
  }
  a.secondary {
    padding: 7px 10px;
    background: var(--surface-2);
    border-color: var(--border);
    color: var(--text-1);
  }
  button.secondary-btn {
    padding: 7px 12px;
    background: transparent;
    border-color: var(--border);
    color: var(--text-1);
  }
  button.primary {
    padding: 7px 12px;
    background: var(--primary);
    color: #fff;
  }
  button.primary:disabled,
  button.secondary-btn:disabled,
  button.open-btn:disabled,
  button.icon-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  button.icon-btn {
    padding: 6px;
    background: transparent;
    color: var(--text-2);
  }
  button.open-btn {
    justify-content: center;
    padding: 9px 12px;
    background: var(--text-1);
    color: #fff;
  }
  .status {
    font-size: 13px;
    line-height: 1.45;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--success-bg);
    color: #065f46;
  }
  .status.partial {
    background: #fff7ed;
    color: #9a3412;
  }
  .status.error {
    background: var(--error-bg);
    color: #991b1b;
  }
  .rejects {
    margin: 0;
    padding-left: 18px;
    font-size: 12px;
    color: var(--text-2);
    max-height: 160px;
    overflow: auto;
  }
</style>
