<script lang="ts">
  import { pullAgentRegistration, type PullAgentRegistration, type PullAgentStatus } from "@surreal-ck/shared/delivery-pull-agent";
  import { deliveryCatalog } from "../lib/i18n/delivery";
  import { localeTag } from "../lib/i18n/locale";

  let { agent, busy, paid, onconfigure }: {
    agent?: PullAgentStatus;
    busy: boolean;
    paid: boolean;
    onconfigure: (registration?: PullAgentRegistration) => Promise<void>;
  } = $props();

  let fingerprint = $state("");
  const registration = $derived.by(() => {
    const parts = fingerprint.trim().split(/\s+/u);
    if (parts.length === 2) return pullAgentRegistration.safeParse({ fingerprint: parts[0], pollFingerprint: parts[1] }).data;
  });
  const { messages, language } = $derived($deliveryCatalog);
  const copy = $derived(messages.agent);
  const date = $derived(new Intl.DateTimeFormat(localeTag(language), { dateStyle: "medium", timeStyle: "short" }));
  const connection = $derived.by(() => {
    const heartbeat = agent?.heartbeatAt;
    if (!heartbeat) return copy.waiting;
    return Date.now() - Date.parse(heartbeat) <= 90_000 ? copy.online : copy.offline;
  });

  async function connect() {
    if (!registration) return;
    await onconfigure(registration);
    fingerprint = "";
  }
</script>

<section class="card">
  <h2>{copy.title}</h2>
  <p>{agent?.enabled ? `${copy.enabled} · ${connection}` : copy.disabled}</p>
  <dl>
    <div><dt>{copy.heartbeat}</dt><dd>{agent?.heartbeatAt ? date.format(new Date(agent.heartbeatAt)) : copy.none}</dd></div>
    <div><dt>{copy.pull}</dt><dd>{agent?.lastPull ? `${messages.agentChecks[agent.lastPull.result]} · ${date.format(new Date(agent.lastPull.at))}` : copy.none}</dd></div>
    <div><dt>{copy.receipt}</dt><dd>{agent?.lastReceipt
      ? `${messages.agentReports[agent.lastReceipt.report.status]} · ${date.format(new Date(agent.lastReceipt.report.finishedAt))}` : copy.none}</dd></div>
  </dl>
  {#if agent?.enabled}
    <button type="button" disabled={busy} onclick={() => onconfigure()}>{copy.disable}</button>
  {:else if paid}
    <p>{copy.guide}</p>
    <label>{copy.fingerprint}<input autocomplete="off" spellcheck="false" maxlength="143" bind:value={fingerprint} /></label>
    <button type="button" disabled={busy || !registration} onclick={connect}>{copy.enable}</button>
  {/if}
</section>

<style>
  .card { display: grid; gap: 10px; padding: 20px 22px; border: 1px solid var(--border); border-radius: 17px; background: var(--surface-2); }
  h2 { font-size: 15px; }
  p, dt, dd, label { font-size: 13px; }
  dl { display: grid; gap: 6px; }
  dl div { display: flex; flex-wrap: wrap; gap: 8px; }
  dt, label { color: var(--text-2); }
  label { display: grid; gap: 5px; }
  input, button { padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text-1); font-size: 13px; }
  button { justify-self: start; cursor: pointer; }
  button:disabled { opacity: .5; cursor: not-allowed; }
</style>
