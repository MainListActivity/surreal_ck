<script lang="ts">
  import PaperAdditions from "./PaperAdditions.svelte";
  import { onMount } from "svelte";
  import BankruptcyCasePanel from "./BankruptcyCasePanel.svelte";
  import { getToken } from "../lib/auth";
  import { claimsTokensCatalog } from "../lib/i18n/claims-tokens";
  import { claimLabels } from "../lib/i18n/claim-labels";
  import type { ClaimItem, ClaimNature } from "@surreal-ck/shared/claims-portal";

  let { endpoint, row, slug, task, onsubmitted }: { task?:string; slug?: string; endpoint: string; row: { id: string; name: string; identity_code: string }; onsubmitted?: () => void } = $props();
  const t = $derived($claimsTokensCatalog.messages);
  const labels = $derived(claimLabels[$claimsTokensCatalog.language]);
  type Draft = { id: string; received: string; source: string; statement?: string; review: boolean;
    items: ClaimItem[]; files: { id: string; name: string; size: number }[] };
  type Summary = { submittedId?: string; zone: string; fixed: boolean; today: string; draft?: Draft };
  type Item = { title: string; nature: ClaimNature; principal?: number; fixed_interest?: number; penalty?: number };
  const emptyItem = (): Item => ({ title: "", nature: "ordinary" });
  const zones = Intl.supportedValuesOf("timeZone");
  let info = $state<Summary>();
  let zone = $state("");
  let received = $state("");
  let source = $state("");
  let statement = $state("");
  let items = $state<Item[]>([emptyItem()]);
  let checked = $state(false);
  let fileType = $state("other");
  let busy = $state(false);
  type UploadItem = {
    file: File;
    type: string;
    stage: "paperQueued" | "paperSending" | "paperChecking" | "paperFailed" | "paperConfirmed";
  };
  let queue = $state<UploadItem[]>([]);
  const unresolved = $derived(queue.some(item => item.stage !== "paperConfirmed"));
  let receipt = $state("");
  let error = $state("");
  let caseRequired = $state(false);
  let registeringCase = $state(false);
  const today = $derived(zone ? new Intl.DateTimeFormat("sv-SE",{timeZone:zone}).format() : "");

  class RequestError extends Error {
    readonly code?: string;
    constructor(message: string, code?: string) { super(message); this.code = code; }
  }
  async function request<T>(body: Record<string, unknown> | FormData, path = ""): Promise<T> {
    const token = getToken();
    if (!token) throw new RequestError(t.paperError);
    const headers = new Headers({Authorization: "Bearer " + token});
    if (!(body instanceof FormData)) headers.set("Content-Type", "application/json");
    const response = await fetch(endpoint + path, {method:"POST", headers,
      body: body instanceof FormData ? body : JSON.stringify({rosterId: row.id, task, ...body})});
    if (!response.ok) {
      const data = await response.json() as {error?: {code?: string}};
      if (task && response.status === 403) { info=undefined; queue=[]; throw new RequestError(t.taskEnded); }
      throw new RequestError(data.error?.code === "paper-case-required" ? t.paperCase
        : response.status === 409 ? t.paperConflict : path ? t.paperUploadError
        : response.status === 400 ? t.paperInvalid : t.paperError, data.error?.code);
    }
    return await response.json() as T;
  }
  async function run(task: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    try { await task(); }
    catch (e) {
      caseRequired = e instanceof RequestError && e.code === "paper-case-required";
      error = e instanceof RequestError ? e.message : t.paperError;
    }
    finally { busy = false; }
  }
  async function read(preserveZone = false) {
    const result = await request<Summary>({action:"read",includeHistory:true});
    if (info?.draft?.id !== result.draft?.id) queue = [];
    info = result;
    if (!preserveZone || result.fixed || !zone) zone = result.zone;
    checked = false;
    caseRequired = false;
    registeringCase = false;
  }
  function caseSaved() {
    // Re-check the existing server-side gate, keeping the original paper draft mounted.
    void run(() => read(true));
  }
  onMount(() => { void run(() => read()); });
  async function begin() {
    if (!checked || !info || info.draft) return;
    await request({action:"begin", zone, received, source, items, statement, identity:row.identity_code, creditor:row.name});
    await read();
    if (!info.draft) throw new RequestError(t.paperError);
  }
  async function upload(draft: Draft, batch: UploadItem[]) {
    const path = "/" + encodeURIComponent(row.id) + "/" + encodeURIComponent(draft.id) + "/attachments" + (task ? "?task=" + encodeURIComponent(task) : "");
    for (const item of batch) {
      if (info?.draft?.id !== draft.id) throw new RequestError(t.paperConflict);
      item.stage = "paperSending";
      try {
        // The server derives the same intent from the original type, name, MIME and bytes.
        const body = new FormData();
        body.set("file", item.file);
        body.set("attachmentType", item.type);
        const result = await request<{attachment:{id:string}}>(body, path);
        item.stage = "paperChecking";
        await read();
        if (info?.draft?.id !== draft.id || !info.draft.files.some(f => f.id === result.attachment.id)) {
          throw new RequestError(t.paperUploadError);
        }
        item.stage = "paperConfirmed";
      } catch (e) {
        item.stage = "paperFailed";
        if (e instanceof RequestError && e.code === "paper-case-required") throw e;
        error = e instanceof RequestError ? e.message : t.paperUploadError;
      }
    }
  }
  async function finish(draft: Draft) {
    const result = await request<{receipt:string}>({action:"submit",id:draft.id,files:draft.files.map(f=>f.id)});
    if (!result.receipt) throw new RequestError(t.paperError);
    receipt = result.receipt;
    onsubmitted?.();
  }
</script>

<section aria-label={t.paper}>
  <h4>{t.paper} · {row.name} ({row.identity_code})</h4>
  {#if busy}<p role="status">{t.paperBusy}</p>{/if}
  {#if error}
    <p role="alert">{error}</p>
    {#if !task && (caseRequired || registeringCase)}
      <button type="button" disabled={busy} aria-expanded={registeringCase}
        onclick={() => { registeringCase = !registeringCase; }}>{registeringCase ? t.paperCloseCase : t.paperRegisterCase}</button>
    {/if}
    <button type="button" disabled={busy} onclick={() => void run(() => read(true))}>{t.paperReload}</button>
  {/if}
  {#if registeringCase && !receipt}
    <p>{t.paperCasePreserve}</p>
    <BankruptcyCasePanel canEdit={true} expanded section="case" onupdated={caseSaved} />
  {/if}
  {#if receipt}
    <p role="status">{t.paperDone} {receipt}</p>
  {:else if info?.submittedId && slug}
    <PaperAdditions {slug} roster={row.id} submission={info.submittedId} onupdated={onsubmitted} />
  {:else if info?.draft}
    {@const draft = info.draft}
    <p>{t.paperDate} {draft.received} ({info.zone}) · {draft.source}</p>
    {#if draft.review}<p><strong>{t.paperReview}</strong></p>{/if}
    {#each draft.items as item}
      <p>{item.title} · {labels.nature[item.nature]} · {t.paperPrincipal} {item.principal ?? "—"}
        · {t.paperInterest} {item.fixed_interest ?? "—"} · {t.paperPenalty} {item.penalty ?? "—"}</p>
    {/each}
    {#if draft.statement}<p>{draft.statement}</p>{/if}
    <ul>{#each draft.files as file (file.id)}<li>{file.name} ({file.size} B)</li>{/each}</ul>
    {#if queue.length}
      <div role="status">
        <progress max={queue.length} value={queue.filter(item => item.stage === "paperConfirmed").length} aria-label={t.paperConfirmed}></progress>
        {#each queue as item (item)}
          <div class="file-state">
            <span>{item.file.name} · {t[item.stage]}</span>
            {#if item.stage === "paperFailed" || item.stage === "paperQueued" && !busy}
              <button type="button" disabled={busy} onclick={() => void run(() => upload(draft, [item]))}>{t.retryFile}</button>
              <button type="button" disabled={busy} onclick={() => { queue = queue.filter(entry => entry !== item); }}>{t.paperRemoveFile}</button>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
    <fieldset disabled={busy || !!error || unresolved}>
      <label>{t.paperType}<select bind:value={fileType}>
        {#each Object.entries(labels.attachment) as [key, label]}<option value={key}>{label}</option>{/each}
      </select></label>
      <label>{t.paperUpload}<input type="file" multiple onchange={e => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        if (!files.length || busy || unresolved) return;
        queue = files.map(file => ({ file, type: fileType, stage: "paperQueued" }));
        void run(() => upload(draft, queue));
      }} /></label>
      <button type="button" disabled={!draft.files.length} onclick={() => void run(() => finish(draft))}>{t.paperSubmit}</button>
    </fieldset>
  {:else if info}
    <p>{t.paperInfo}</p>
    <form onsubmit={e => { e.preventDefault(); void run(begin); }}>
      <fieldset disabled={busy || registeringCase} onchange={e => { if (e.target instanceof HTMLElement && !e.target.matches('[type=checkbox]')) checked = false; }}>
        <label>{t.paperZone}<select disabled={info.fixed} bind:value={zone}>
          {#each zones.includes(zone) ? zones : [zone,...zones] as value}<option {value}>{value}</option>{/each}
        </select></label>
        <label>{t.paperDate}<input type="date" max={zone === info.zone ? info.today : today} required bind:value={received} /></label>
        <label>{t.paperSource}<input required maxlength="128" bind:value={source} /></label>
        {#each items as item, i}
          <fieldset>
            <legend>#{i+1}</legend>
            <label>{t.paperTitle}<input required maxlength="512" bind:value={item.title} /></label>
            <label>{t.paperNature}<select bind:value={item.nature}>
              {#each Object.entries(labels.nature) as [key, label]}<option value={key}>{label}</option>{/each}
            </select></label>
            <label>{t.paperPrincipal}<input type="number" min="0" step="any" bind:value={item.principal} /></label>
            <label>{t.paperInterest}<input type="number" min="0" step="any" bind:value={item.fixed_interest} /></label>
            <label>{t.paperPenalty}<input type="number" min="0" step="any" bind:value={item.penalty} /></label>
            {#if items.length > 1}<button type="button" onclick={()=>{items.splice(i,1);checked=false;}}>{t.paperRemove}</button>{/if}
          </fieldset>
        {/each}
        <button type="button" disabled={items.length>=100} onclick={()=>{items.push(emptyItem());checked=false;}}>{t.paperAdd}</button>
        <label>{t.paperStatement}<textarea maxlength="4096" bind:value={statement}></textarea></label>
        <label><input type="checkbox" required bind:checked={checked} /> {t.paperCheck}</label>
        <button disabled={!checked || (!!error && error !== t.paperInvalid)} type="submit">{t.paperSave}</button>
      </fieldset>
    </form>
  {/if}
</section>
<style>
  .file-state {display:flex; align-items:center; gap:.5rem; flex-wrap:wrap; margin:.5rem 0}
  .file-state span {min-width:0; flex:1 1 10rem}
  progress {width:100%}
  section {padding: 1rem; background: var(--bg); border: 1px solid var(--border); border-radius: 12px; overflow-wrap:anywhere; min-width:0}
  fieldset {min-width:0; border:0; padding:0; display:grid; gap:.75rem}
  fieldset fieldset {border:1px solid var(--border); border-radius:.5rem; padding:.75rem; grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))}
  label {min-width:0}
  input:not([type=checkbox]),select,textarea,button {display:block; color:inherit; background:transparent; border:1px solid var(--border); border-radius:.5rem; padding:.6rem; font:inherit; box-sizing:border-box; max-width:100%}
  input:not([type=checkbox]),select,textarea {width:100%; margin-top:.35rem}
  button {cursor:pointer; width:fit-content}
  button:disabled {opacity:.6;cursor:default}
  [role=alert] {font-weight:600}
</style>
