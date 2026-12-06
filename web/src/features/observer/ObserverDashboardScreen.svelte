<script lang="ts">
  import { onMount } from "svelte";
  import { OBSERVER_TIME_ZONE, OBSERVER_TOKEN_PATTERN, type ObserverSession, type ObserverSnapshot } from "@surreal-ck/shared/observer-portal";
  import { formatFor } from "../../lib/i18n/format";
  import { localeTag, selectLocale } from "../../lib/i18n/locale";
  import { observerCatalog } from "../../lib/i18n/observer";
  import { ObserverRequestError, openObserverSession, readObserverSnapshot } from "./observer-api";

  let { slug }: { slug: string } = $props();
  const language = $derived($observerCatalog.language);
  const copy = $derived($observerCatalog.messages);
  const format = $derived(formatFor(language));
  const weekFormat = $derived(new Intl.DateTimeFormat(localeTag(language), { dateStyle: "medium", timeZone: "UTC" }));
  let token = $state("");
  let code = $state("");
  let session = $state<ObserverSession | null>(null);
  let snapshot = $state<ObserverSnapshot | null>(null);
  let busy = $state(false);
  let error = $state<"denied" | "unavailable" | "rateLimited" | "expiredSession" | null>(null);
  let request: AbortController | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  function reset() {
    request?.abort();
    clearTimeout(expiryTimer);
    code = "";
    session = null;
    snapshot = null;
    busy = false;
  }

  onMount(() => {
    const readLink = () => {
      const next = window.location.hash.slice(1);
      reset();
      token = OBSERVER_TOKEN_PATTERN.test(next) ? next : "";
      error = token ? null : "denied";
    };
    readLink();
    window.addEventListener("hashchange", readLink);
    return () => {
      window.removeEventListener("hashchange", readLink);
      reset();
    };
  });

  async function load(unlock: boolean) {
    if (busy || !token || (!unlock && !session)) return;
    const controller = new AbortController();
    request = controller;
    busy = true;
    error = null;
    try {
      const opened = unlock ? await openObserverSession(slug, token, code, controller.signal) : session!;
      if (controller.signal.aborted) return;
      const result = await readObserverSnapshot(slug, token, opened.session, controller.signal);
      if (controller.signal.aborted) return;
      snapshot = result;
      session = opened;
      code = "";
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(() => {
        reset();
        error = "expiredSession";
      }, Math.max(0, opened.expires_at - Date.now()));
    } catch (cause) {
      if (controller.signal.aborted) return;
      reset();
      error = cause instanceof ObserverRequestError && cause.status === 401 ? "denied"
        : cause instanceof ObserverRequestError && cause.status === 429 ? "rateLimited" : "unavailable";
    } finally {
      if (!controller.signal.aborted) busy = false;
    }
  }

  const figures = $derived(snapshot ? [
    { label: copy.submitted, value: snapshot.submitted_count, money: false },
    { label: copy.reviewed, value: snapshot.reviewed_count, money: false },
    { label: copy.declared, value: snapshot.declared_total, money: true },
    { label: copy.confirmed, value: snapshot.confirmed_total, money: true },
  ].filter(({ value }) => value !== null) : []);

  const groups = $derived(snapshot ? [
    { label: copy.stageDistribution, rows: snapshot.stage_counts?.map(({ group, count }) => ({ name: copy.stages[group], count })) },
    { label: copy.typeDistribution, rows: snapshot.claim_type_distribution?.map(({ group, count }) => ({ name: copy.types[group], count })) },
    { label: copy.byWeek, rows: snapshot.weekly_progress?.map(({ week_start, count }) => ({
      name: week_start === "other" ? copy.stages.other : weekFormat.format(new Date(`${week_start}T00:00:00Z`)), count,
    })) },
  ].filter(({ rows }) => rows && rows.length) : []);
</script>

<main class="observer" lang={localeTag(language)}>
  <header>
    <h1>{copy.title}</h1>
    <label class="language">
      <span>{copy.language}</span>
      <select value={language} onchange={(event) => selectLocale(event.currentTarget.value === "en" ? "en" : "zh")}>
        <option value="zh">{copy.chinese}</option>
        <option value="en">{copy.english}</option>
      </select>
    </label>
  </header>

  {#if error}<p class="notice" role="alert">{copy[error]}</p>{/if}
  {#if !snapshot && token}
    <form class="access surface" onsubmit={(event) => { event.preventDefault(); void load(true); }}>
      <p>{copy.codeInstructions}</p>
      <label>
        {copy.accessCode}
        <input type="password" autocomplete="off" spellcheck="false" required maxlength="32" bind:value={code} />
      </label>
      <button type="submit" disabled={busy}>{busy ? copy.opening : copy.open}</button>
    </form>
  {:else if snapshot}
    <div class="metadata">
      <dl>
        {#if snapshot.generated_at}
          <div><dt>{copy.generatedAt}</dt><dd><time datetime={snapshot.generated_at}>{format.datetime(snapshot.generated_at, OBSERVER_TIME_ZONE)}</time></dd></div>
        {/if}
        {#if snapshot.metric_version}
          <div><dt>{copy.version}</dt><dd>{snapshot.metric_version}</dd></div>
        {/if}
      </dl>
      <button type="button" disabled={busy} onclick={() => void load(false)}>{busy ? copy.loading : copy.refresh}</button>
    </div>
    {#if snapshot.generated_at === null}
      <p class="surface">{copy.noSnapshot}</p>
    {:else if !figures.length && !groups.length}
      <p class="surface">{copy.noVisibleMetrics}</p>
    {:else}
      {#if figures.length}
        <dl class="figures">
          {#each figures as { label, value, money } (label)}
            {#if value !== null}
              <div class="surface"><dt>{label}</dt><dd>{money ? format.currency(value, "CNY") : format.number(value)}</dd></div>
            {/if}
          {/each}
        </dl>
      {/if}
      <div class="groups">
        {#each groups as { label, rows } (label)}
          <section class="surface">
            <h2>{label}</h2>
            <dl>
              {#each rows ?? [] as { name, count } (name)}
                <div><dt>{name}</dt><dd>{format.number(count)}</dd></div>
              {/each}
            </dl>
          </section>
        {/each}
      </div>
    {/if}
  {/if}
</main>

<style>
  .observer { width: min(64rem, 100%); margin: 0 auto; padding: clamp(1rem, 4vw, 3rem); color: var(--foreground); }
  header, .metadata { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
  h1 { margin: 0; font-size: clamp(1.4rem, 4vw, 2rem); font-weight: 650; }
  h2 { margin: 0 0 .75rem; font-weight: 600; }
  .surface { border: 1px solid var(--border); background: var(--card); border-radius: .75rem; padding: 1rem; }
  .access { display: grid; justify-items: start; gap: .85rem; max-width: 26rem; margin-top: 1.5rem; }
  .access label { display: grid; gap: .3rem; width: 100%; }
  .language { display: flex; align-items: center; gap: .5rem; font-size: .875rem; }
  input, select, button { border: 1px solid var(--border); border-radius: .4rem; padding: .45rem .65rem; }
  button { background: var(--primary); color: var(--primary-foreground); cursor: pointer; }
  button:disabled { opacity: .65; cursor: default; }
  .metadata { margin: 1rem 0; }
  .metadata dl { display: flex; gap: .75rem 1.25rem; flex-wrap: wrap; }
  .metadata dt, .figures dt { font-size: .875rem; color: var(--muted-foreground); }
  .figures, .groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: .75rem; }
  .figures { margin: 0 0 .75rem; }
  .figures dd { font-size: 1.35rem; font-weight: 650; font-variant-numeric: tabular-nums; }
  .groups dl div { display: flex; justify-content: space-between; gap: .75rem; border-top: 1px solid var(--border); padding: .45rem 0; }
  .groups dd { font-variant-numeric: tabular-nums; }
  dd { margin: 0; }
  .notice { color: var(--destructive); margin: 1rem 0 0; }
</style>
