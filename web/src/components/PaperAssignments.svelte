<script lang="ts">
  import { onMount } from "svelte";
  import { authFetch } from "../lib/api";
  import { getWebRuntimeConfig } from "../runtime-config";
  import { paperTime } from "../lib/paper-time";
  import { claimsTokensCatalog } from "../lib/i18n/claims-tokens";
  import PaperClaim from "./PaperClaim.svelte";

  let { slug, selected, onassigned }: { slug:string; selected?:string[]; onassigned?:()=>void } = $props();
  type Task = {id:string; roster:string; name:string; identity_code:string; member:string; assigned:string};
  type List = {people:{id:string; name:string; email:string}[]; tasks:Task[]};
  const t = $derived($claimsTokensCatalog.messages);
  const path = $derived<`/api/${string}`>(`/api/workspaces/${encodeURIComponent(slug)}/claims-portal/paper`);
  const endpoint = $derived((getWebRuntimeConfig()?.apiBaseUrl?.replace(/\/+$/, "") ?? "") + path);
  let list = $state<List>();
  let member = $state("");
  let expanded = $state("");
  let confirmed = $state(false);
  let busy = $state(false);
  let failed = $state(false);
  let saved = $state(false);

  async function request(data: Record<string,unknown>) {
    const response = await authFetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
    if (!response.ok) throw new Error(String(response.status));
    return response;
  }
  async function update(change?:Record<string,unknown>) {
    if (busy) return;
    busy=true;
    failed=saved=false;
    try {
      if (change) {
        await request(change);
        if (change.action==="assign") onassigned?.();
        saved=true;
      }
      confirmed=false;
      list=await (await request({action:"tasks"})).json() as List;
      if (!list.tasks.some(task=>task.id===expanded)) expanded="";
    } catch {
      failed=true;
      list=undefined;
      expanded="";
    } finally { busy=false; }
  }
  onMount(()=>{void update()});
</script>

<section aria-label={t.tasks}>
  <header>
    <strong>{t.tasks}</strong>
    <button type="button" disabled={busy} onclick={()=>void update()}>{t.taskRefresh}</button>
  </header>
  {#if failed}<p role="alert">{t.taskError}</p>{/if}
  {#if saved}<p role="status">{t.taskSaved}</p>{/if}
  {#if list}
    {#if selected}
      {#if list.people.length}
        <label>{t.taskMember}
          <select bind:value={member} disabled={busy} onchange={()=>confirmed=false}>
            <option value="">{t.chooseMember}</option>
            {#each list.people as person}
              <option value={person.id}>{person.name}{person.name!==person.email ? " · "+person.email : ""}</option>
            {/each}
          </select>
        </label>
        <label><input type="checkbox" bind:checked={confirmed} disabled={busy || !member} /> {t.taskScope}</label>
        <button type="button" disabled={busy || !member || !confirmed || !selected.length || selected.length>500}
          onclick={()=>void update({action:"assign",member,rosters:selected})}>{t.assignCount(selected.length)}</button>
      {:else}
        <p>{t.noMembers}</p>
      {/if}
    {:else}
      <p>{t.intakeOnly}</p>
    {/if}
    {#each list.tasks as task (task.id)}
      <article>
        <strong>{task.name} · {task.identity_code}</strong>
        <small>{paperTime(task.assigned,$claimsTokensCatalog.language)}</small>
        {#if selected}
          <span>{list.people.find(person=>person.id===task.member)?.name ?? t.removedMember}</span>
          <button type="button" disabled={busy} onclick={()=>void update({action:"withdraw",task:task.id})}>{t.withdrawTask}</button>
        {:else}
          <button type="button" disabled={busy} aria-expanded={expanded===task.id}
            onclick={()=>expanded=expanded===task.id?"":task.id}>{t.paper}</button>
          {#if expanded===task.id}
            <PaperClaim {endpoint} task={task.id} row={{...task,id:task.roster}} />
          {/if}
        {/if}
      </article>
    {:else}
      <p>{t.noTasks}</p>
    {/each}
  {/if}
</section>

<style>
  section,article {display:grid;gap:.65rem;min-width:0;grid-template-columns:minmax(0,1fr);overflow-wrap:anywhere}
  section {padding:1rem;border:1px solid var(--line,#ddd);border-radius:.75rem;margin:.75rem 0}
  article {border-top:1px solid var(--line,#ddd);padding-top:.75rem}
  header {display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem}
  select,button {max-width:100%;min-height:44px;white-space:normal;font:inherit}
  select {display:block;width:100%}
  button {justify-self:start;padding:.45rem .8rem;border:1px solid currentColor;border-radius:.5rem;color:inherit;background:transparent;cursor:pointer}
  button:disabled {opacity:.55;cursor:default}
  p {margin:0}
</style>
