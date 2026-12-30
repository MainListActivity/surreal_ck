<script lang="ts">
  import { onMount } from "svelte";
  import type { PaperHistory } from "@surreal-ck/shared/claims-portal";
  import { authFetch } from "../lib/api";
  import { paperTime } from "../lib/paper-time";
  import { claimsTokensCatalog } from "../lib/i18n/claims-tokens";
  import { claimLabels } from "../lib/i18n/claim-labels";

  let { slug, roster, submission, allowVerification = false, onupdated }: {
    slug: string; roster: string; submission: string; allowVerification?: boolean; onupdated?: () => void;
  } = $props();
  const path = $derived<`/api/${string}`>(`/api/workspaces/${encodeURIComponent(slug)}/claims-portal/paper`);
  const lang = $derived($claimsTokensCatalog.language);
  const t = $derived($claimsTokensCatalog.messages);
  let history = $state<PaperHistory>();
  let busy = $state(false);
  let error = $state("");
  let success = $state("");
  let received = $state("");
  let today = $state("");
  let zone = $state("");
  let note = $state("");
  let corrects = $state("");
  let reason = $state("");
  let confirmed = $state(false);
  let exceptionReason = $state("");
  let reviewing = $state("");
  let outcome = $state("retain");
  let request = $state("");
  let reviewReason = $state("");
  let selected = $state<string[]>([]);
  let attachmentType = $state("other");
  let input = $state<HTMLInputElement>();
  const replaced = $derived(new Set(history?.items.map(item => item.previous)));
  const memberNames = $derived(new Map(history?.members?.map(member => [member.subject, member.label])));
  function memberName(subject: string | undefined, fallback = "") {
    if (!subject || !history?.members) return fallback || subject;
    return memberNames.get(subject) ?? `${t.removedMember} (${subject})`;
  }
  const local = (iso:string) => paperTime(iso,lang);

  async function post(body: Record<string,unknown>) {
    const response = await authFetch(path,{method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({...body,id:submission,rosterId:roster})});
    if (!response.ok) throw new Error(String(response.status));
    return response;
  }
  async function refresh() {
    const data = await (await post({action:"history"})).json() as {history: PaperHistory; today: string; zone: string};
    if (data.history.submission !== submission) throw new Error("409");
    today=data.today;
    zone=data.zone;
    confirmed=false;
    exceptionReason="";
    history=data.history;
    selected=selected.filter(id=>data.history.staged.some(file=>file.id===id));
  }
  async function run(task:()=>Promise<void>){
    if (busy) return;
    busy=true;
    error=success="";
    try { await task(); }
    catch(e) { error=e instanceof Error && e.message==="409" ? t.paperConflict : t.paperError; }
    finally { busy=false; }
  }
  onMount(()=>{void run(refresh)});
  async function upload(files:File[]){
    try {
      for(const file of files){
        const form=new FormData();
        form.set("attachmentType",attachmentType);
        form.set("file",file);
        const url=`${path}/${encodeURIComponent(roster)}/${encodeURIComponent(submission)}/attachments?addition=1` as const;
        const response=await authFetch(url,{method:"POST",body:form});
        if(!response.ok) throw new Error(String(response.status));
        const {attachment}=await response.json() as {attachment:{id:string}};
        selected=[...new Set([...selected,attachment.id])];
      }
    } finally {
      if(input) input.value="";
      await refresh();
    }
  }
  async function save(){
    if(!history) return;
    if(selected.length && selected.some(id=>!history?.staged.some(file=>file.id===id))) throw new Error("409");
    await post({action:"add",version:(history.items[0]?.version??0)+1, decision:history.decision,
      received,note,corrects,reason:corrects?reason:"",files:selected});
    note=received=reason=corrects="";
    selected=[];
    await refresh();
    success=t.additionSaved;
    onupdated?.();
  }
  async function verify() {
    const check = history?.check;
    if (!confirmed || !check || !allowVerification || (!check.canVerify && !check.canExcept)) return;
    await post({ action: "verify", confirm: confirmed, outcome: check.canVerify ? "verified" : "exception",
      reason: check.canVerify ? "" : exceptionReason.trim() });
    confirmed = false;
    await refresh();
    success = t.reviewSaved;
    onupdated?.();
  }
  async function review(){
    await post({action:"dispose",addition:reviewing,outcome,reason:reviewReason,request,decision:history?.decision});
    reviewing=reviewReason=request="";
    await refresh();
    success=t.reviewSaved;
    onupdated?.();
  }
</script>

<section aria-label={t.additions}>
  <h4>{t.additions}</h4>
  {#if busy}<p role="status">{t.paperBusy}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if success}<p role="status">{success}</p>{/if}
  <button type="button" disabled={busy} onclick={()=>void run(refresh)}>{t.paperReload}</button>
  {#if history}
    <p>{t.original} · {t.paperDate} {history.received} ({zone}) · {t.recorded} {local(history.at)}</p>
    {#if history.enteredBy}<p>{t.enteredBy} · {memberName(history.enteredBy)}</p>{/if}
    {#if history.check}
      {@const check = history.check}
      <fieldset disabled={busy}>
        <legend>{t.initialCheck}</legend>
        <strong>{t[check.outcome]}</strong>
        {#if check.at}<p>{check.outcome === "exception" ? t.exceptionBy : t.reviewedBy} · {memberName(check.reviewer)} · {local(check.at)}</p>{/if}
        {#if check.reason}<p>{check.reason}</p>{/if}
        {#if check.outcome === "pending" && allowVerification}
          {#if check.canVerify || check.canExcept}
            {#if check.canExcept}
              <label>{t.exceptionReason}<textarea maxlength="2000" bind:value={exceptionReason}></textarea></label>
            {/if}
            <label class="file"><input type="checkbox" bind:checked={confirmed}/>
              {check.canVerify ? t.confirmInitial : t.confirmException}</label>
            <button type="button" disabled={!confirmed || (check.canExcept && !exceptionReason.trim())}
              onclick={()=>void run(verify)}>{check.canVerify ? t.verifyInitial : t.allowException}</button>
          {:else}
            <p>{t.needsAnother}</p>
          {/if}
        {/if}
      </fieldset>
    {/if}
    <fieldset disabled={busy}>
      <legend>{t.add}</legend>
      <label>{t.paperDate} ({zone})<input type="date" max={today} bind:value={received}/></label>
      <label>{t.addNote}<textarea rows="3" maxlength="4000" bind:value={note}></textarea></label>
      <label>{t.paperType}<select bind:value={attachmentType}>
        {#each Object.entries(claimLabels[lang].attachment) as [key,label]}<option value={key}>{label}</option>{/each}
      </select></label>
      <label>{t.addFiles}<input type="file" multiple bind:this={input}
        onchange={e=>{const files=Array.from(e.currentTarget.files??[]);void run(()=>upload(files))}}/></label>
      {#each history.staged as file (file.id)}
        <label class="file"><input type="checkbox" value={file.id} bind:group={selected}/> {file.name}</label>
      {/each}
      <label>{t.correct}<select bind:value={corrects}>
        <option value="">{t.newAddition}</option>
        {#each history.items.filter(item=>!replaced.has(item.version)) as item}
          <option value={item.id}>{t.version} {item.version}</option>
        {/each}
      </select></label>
      {#if corrects}<label>{t.reason}<textarea maxlength="4000" bind:value={reason}></textarea></label>{/if}
      {#if history.decision}<p>{t.independent}</p>{/if}
      <button type="button" disabled={!received||received>today||(!note.trim()&&!selected.length)||!!corrects&&!reason.trim()}
        onclick={()=>void run(save)}>{t.saveAddition}</button>
    </fieldset>
    {#each history.items as item (item.id)}
      <article>
        <strong>{t.version} {item.version}{replaced.has(item.version)?" · "+t.replaced:""}</strong>
        <p>{t.paperDate} {item.received} ({zone}) · {t.recorded} {local(item.at)} · {memberName(item.actor, item.by)}</p>
        {#if item.previous}<p>{t.correct} {item.previous} · {item.reason}</p>{/if}
        {#if item.note}<p>{item.note}</p>{/if}
        {#each item.files as file}<p>{file}</p>{/each}
        {#if item.decision}
          <p>{t.baseDecision} {item.decision}</p>
          {#if item.review}
            <p>{t[item.review.outcome]} · {memberName(item.review.actor, item.review.by)} · {local(item.review.at)} · {item.review.reason}</p>
            {#if item.review.request}<p>{t.publicRequest} · {item.review.request}</p>{/if}
            {#if item.review.outcome==="reconsider" && history.decision===item.review.decision}<p>{t.reconsiderHint}</p>{/if}
          {:else if !replaced.has(item.version)}
            <button type="button" disabled={busy} onclick={()=>{reviewing=item.id;outcome="retain";request=reviewReason=""}}>{t.pendingReview}</button>
            {#if reviewing===item.id}
              <fieldset disabled={busy}>
                <legend>{t.pendingReview}</legend>
                <select aria-label={t.pendingReview} bind:value={outcome}>
                  <option value="retain">{t.retain}</option>
                  {#if history.stage!=="final"}<option value="reconsider">{t.reconsider}</option>{/if}
                  <option value="return">{t.return}</option>
                </select>
                <label>{t.internal}<textarea maxlength="4000" bind:value={reviewReason}></textarea></label>
                {#if outcome==="return"}<label>{t.publicRequest}<textarea maxlength="4000" bind:value={request}></textarea></label>{/if}
                <button type="button" disabled={!reviewReason.trim()||outcome==="return"&&!request.trim()} onclick={()=>void run(review)}>{t.confirmReview}</button>
              </fieldset>
            {/if}
          {/if}
        {/if}
      </article>
    {/each}
  {/if}
</section>
<style>
  section,article,fieldset,label:not(.file){display:grid;gap:.65rem;min-width:0;grid-template-columns:minmax(0,1fr)}
  section{overflow-wrap:anywhere;margin-block:1rem}
  article,fieldset{padding:.8rem;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:.6rem;margin:0}
  input:not([type=checkbox]),select,textarea,button{box-sizing:border-box;min-width:0;max-width:100%;font:inherit;color:inherit;background:transparent;min-height:44px;border:1px solid color-mix(in srgb,currentColor 30%,transparent);border-radius:.45rem;padding:.5rem}
  button{cursor:pointer;font-weight:600}
  button:disabled{opacity:.55;cursor:default}
  p,h4{margin:0;white-space:pre-wrap}
  .file{padding:.65rem}
</style>
