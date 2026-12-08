<script lang="ts">
  import keyScript from "@surreal-ck/shared/delivery-ssh-key.sh?raw";
  import grantScript from "@surreal-ck/shared/delivery-upgrade-access.sh?raw";
  import {
    maintenanceWindow, upgradeProbePath, type DeliveryUpgrade, type MaintenanceWindow,
  } from "@surreal-ck/shared/delivery-upgrade";

  import { deliveryCatalog } from "../lib/i18n/delivery";
  import { localeTag } from "../lib/i18n/locale";

  let { upgrade, busy, paid, pullEnabled, onbook, onconfirm }: {
    upgrade?: DeliveryUpgrade;
    busy: boolean;
    paid: boolean;
    pullEnabled: boolean;
    onbook: (upgrade: DeliveryUpgrade, window: MaintenanceWindow) => void;
    onconfirm: (upgrade: DeliveryUpgrade, window: MaintenanceWindow) => void;
  } = $props();

  let startsAt = $state("");
  let endsAt = $state("");
  let authorized = $state(false);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { messages, language } = $derived($deliveryCatalog);
  const copy = $derived(messages.upgrade);
  const date = $derived(new Intl.DateTimeFormat(localeTag(language), { dateStyle: "medium", timeStyle: "short" }));

  function utc(value: string): string | undefined {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return new Date(time).toISOString().replace(".000Z", "Z");
  }

  const window = $derived(maintenanceWindow.safeParse({ startsAt: utc(startsAt), endsAt: utc(endsAt) }).data);

  function downloadGrant() {
    const url = URL.createObjectURL(new Blob([keyScript, "\n", grantScript], { type: "text/x-shellscript" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "maintenance-access.sh";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  function grantCommand(offer: Extract<DeliveryUpgrade, { access: unknown }>, window: MaintenanceWindow): string {
    return ["sudo bash maintenance-access.sh grant", offer.id, Date.parse(window.startsAt) / 1000, Date.parse(window.endsAt) / 1000,
      offer.access.source, offer.access.user, offer.access.key].join(" ");
  }

</script>

<section class="card">
  <h2>{copy.title}</h2>
  {#if !upgrade}
    <p>{copy.waitRelease}</p>
  {:else}
    <p><strong>{upgrade.release.name}</strong> · {copy.release(upgrade.release.publishedAt)} · {messages.upgradeStates[upgrade.state]}</p>
    {#if "transport" in upgrade}
      <p>{copy.pull}</p>
    {/if}
    {#if upgrade.release.migration !== "none"}
      <p>{copy.migration[upgrade.release.migration]}</p>
      {#if upgrade.release.recoveryGuide}
        <a href={upgrade.release.recoveryGuide} target="_blank" rel="noopener noreferrer">{copy.recoveryGuide}</a>
      {/if}
    {/if}
    {#if upgrade.state === "offered" && paid}
      <p>{copy.timezone(timezone)}</p>
      <label>{copy.startsAt}<input type="datetime-local" bind:value={startsAt} /></label>
      <label>{copy.endsAt}<input type="datetime-local" bind:value={endsAt} /></label>
      {#if "transport" in upgrade && !pullEnabled}
        <p>{copy.enablePull}</p>
      {/if}
      <button type="button" disabled={busy || !window || ("transport" in upgrade && !pullEnabled)}
        onclick={() => { if (upgrade && window) onbook(upgrade, window); }}>
        {"transport" in upgrade ? copy.bookPull : copy.book}
      </button>
    {/if}
    {#if upgrade.window}
      <p>{copy.window(date.format(new Date(upgrade.window.startsAt)), date.format(new Date(upgrade.window.endsAt)), timezone)}</p>
      {#if upgrade.state === "awaiting_access" && paid && "access" in upgrade}
        <p>{copy.grant(upgrade.access.user, upgrade.access.source)}</p>
        <button type="button" onclick={downloadGrant}>{copy.downloadGrant}</button>
        <pre>{grantCommand(upgrade, upgrade.window)}</pre>
        <label class="check"><input type="checkbox" bind:checked={authorized} />{copy.grantConfirmed}</label>
        <button type="button" disabled={busy || !authorized} onclick={() => { if (upgrade?.window) onconfirm(upgrade, upgrade.window); }}>{copy.confirmGrant}</button>
      {:else if upgrade.state === "upgrading"}
        <p>{copy.probe}</p>
        <a href={`https://${upgrade.appDomain}${upgradeProbePath(upgrade.id)}`} target="_blank" rel="noopener noreferrer">{copy.openProbe}</a>
      {/if}
    {/if}
    {#if upgrade.report}
      {@const report = upgrade.report}
      {#if report.reason}<p>{messages.upgradeReasons[report.reason]}</p>{/if}
      {#if report.backup}<p>{copy.snapshot(report.backup.object, date.format(new Date(report.backup.verifiedAt)))}</p>{/if}
      {#if "cleanup" in report}
        <p>{copy.cleanup(report.cleanup.publicKeyRemoved, report.cleanup.port22Closed)}</p>
        {#if !report.cleanup.publicKeyRemoved || !report.cleanup.port22Closed}
          <p>{copy.cleanUp}</p>
        {/if}
      {/if}
    {/if}
  {/if}
</section>

<style>
  .card { display: grid; gap: 12px; padding: 20px 22px; border: 1px solid var(--border); border-radius: 17px; background: var(--surface-2); }
  h2 { font-size: 15px; }
  p, label, a { font-size: 13px; }
  label { display: grid; gap: 5px; }
  .check { display: flex; align-items: center; gap: 6px; }
  input, button { padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text-1); font-size: 13px; }
  button { justify-self: start; cursor: pointer; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  pre { overflow-x: auto; font-size: 12px; }
  a { color: var(--primary); }
</style>
