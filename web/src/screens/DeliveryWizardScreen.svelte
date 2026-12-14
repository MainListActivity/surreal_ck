<script lang="ts">
  import { startIdleRefresh, waitUntilVisible } from "../lib/idle-refresh";
  import { onMount } from "svelte";
  import DeliveryPullAgentCard from "./DeliveryPullAgentCard.svelte";
  import DeliveryUpgradeCard from "./DeliveryUpgradeCard.svelte";
  import { ArrowLeft, Cloud as CloudIcon, KeyRound, ShieldCheck } from "@lucide/svelte";
  import { deliveryCatalog } from "../lib/i18n/delivery";
  import { cloudAuthorization, cloudGrantSchemas } from "@surreal-ck/shared/delivery-cloud-authorization";
  import { cloudRegions, cloudSizes, isMainlandRegion, type DeliveryOrderView } from "@surreal-ck/shared/delivery-order";
  import {
    createDeliveryClient, DeliveryApiError, deliveryErrorMessage, estimateMonthlyUsd, providerGuides, submitCredential,
    type Cloud, type Provider,
  } from "../lib/delivery/wizard";

  let { orderId, onback }: { orderId: string; onback?: () => void } = $props();

  const client = createDeliveryClient();

  const configurable = new Set(["paid", "credentials_pending", "preflight_failed", "plan_ready"]);

  let view = $state<DeliveryOrderView | null>(null);
  let needCountry = $state(false);
  let country = $state("");
  let error = $state<{ cause: unknown } | "credential-format" | null>(null);
  let busy = $state(false);
  let editingCloud = $state(false);
  let provider = $state<Provider>("aws");
  let region = $state("us-east-1");
  let size = $state<Cloud["size"]>("S");
  let architecture = $state<NonNullable<Cloud["architecture"]>>("amd64");
  let domain = $state("");
  let icpFiled = $state(false);
  let credential = $state<Record<string, string>>({});
  let agreed = $state(false);

  const { messages, language } = $derived($deliveryCatalog);
  const { wizard: copy, guide: cloudGuide } = $derived(messages);
  const mainland = $derived(isMainlandRegion(region));
  const showCloudForm = $derived(Boolean(view && configurable.has(view.state) && !view.consent && (editingCloud || !view.cloud)));
  const awaitingCredentials = $derived(Boolean(view?.state === "credentials_pending" && view.cloud && !view.preflightPending && !editingCloud));

  const authorization = $derived.by(() => {
    if (!view?.cloud || !view.authorization) return;
    const cloud = view.cloud;
    if (cloud.provider === "gcp") {
      const grant = cloudGrantSchemas.gcp.safeParse(credential).data;
      return cloudAuthorization(view.authorization, orderId, cloud, grant && { provider: "gcp", ...grant });
    }
    if (cloud.provider === "azure") {
      const grant = cloudGrantSchemas.azure.safeParse(credential).data;
      return cloudAuthorization(view.authorization, orderId, cloud, grant && { provider: "azure", ...grant });
    }
    if (cloud.provider === "tencent") {
      const grant = cloudGrantSchemas.tencent.safeParse(credential).data;
      return cloudAuthorization(view.authorization, orderId, cloud, grant && { provider: "tencent", ...grant });
    }
    if (cloud.provider === "oci") {
      const scope = cloudGrantSchemas.oci.pick({ groupId: true, compartmentId: true }).safeParse({
        groupId: credential.groupId, compartmentId: credential.compartmentId,
      }).data;
      return cloudAuthorization(view.authorization, orderId, cloud, scope && { provider: "oci", ...scope });
    }
    return cloudAuthorization(view.authorization, orderId, cloud);
  });

  async function run(action: () => Promise<DeliveryOrderView | void>) {
    busy = true;
    error = null;
    try {
      const next = await action();
      if (next) view = next;
    } catch (cause) {
      error = { cause };
    } finally {
      busy = false;
    }
  }

  async function load() {
    try {
      view = await client.load(orderId);
    } catch (cause) {
      if (!(cause instanceof DeliveryApiError) || cause.status !== 404) {
        error = { cause };
        return;
      }
      try {
        view = await client.claim(orderId);
      } catch (claimError) {
        if (claimError instanceof DeliveryApiError && claimError.code === "delivery-country-required") needCountry = true;
        else error = { cause: claimError };
      }
    }
  }

  function selectProvider(next: Provider) {
    provider = next;
    region = cloudRegions[next][0].id;
    credential = {};
  }

  function saveCloud() {
    const cloud: Cloud = { provider, region, size,
      ...(provider === "oci" ? { architecture } : {}),
      ...(mainland ? { domain: domain.trim(), icpFiled: icpFiled ? true : undefined } : {}),
    };
    void run(async () => {
      const next = await client.configure(orderId, cloud);
      editingCloud = false;
      return next;
    });
  }

  function uploadCredential() {
    void run(async () => {
      if (!view?.cloud) return;
      const grant = cloudGrantSchemas[view.cloud.provider].safeParse($state.snapshot(credential));
      if (!grant.success) {
        error = "credential-format";
        return;
      }
      const ticket = await client.issueUpload(orderId);
      await submitCredential(ticket, grant.data);
      credential = {};
      return client.load(orderId);
    });
  }

  onMount(() => {
    const controller = new AbortController();
    void waitUntilVisible(controller.signal).then(load, () => {});
    return () => controller.abort();
  });

  const orderState = $derived(view?.state);
  $effect(() => {
    // Restart the short delay on transitions, including user-initiated ones.
    if (!orderState) return;
    return startIdleRefresh("delivery", async () => {
      if (!view || busy) return "ok";
      const previous = view;
      const next = await client.load(orderId);
      if (busy || view !== previous) return "ok";
      view = next;
      return previous.state === next.state ? "backoff" : "ok";
    });
  });
</script>

<div class="delivery-page">
  <header class="topbar">
    <button class="back" type="button" onclick={() => onback?.()}><ArrowLeft size={14} />{copy.back}</button>
    <span class="brand"><CloudIcon size={15} />{copy.title}</span>
  </header>

  <main class="content">
    <section class="hero">
      <h1>{copy.order(orderId)}</h1>
      {#if view}<p>{messages.orderStates[view.state]}{view.paymentStatus === "reversed" ? copy.paymentReversed : ""}</p>{/if}
    </section>

    {#if error}<p class="error" role="alert">{error === "credential-format" ? copy.invalidCredentialFormat : deliveryErrorMessage(error.cause, language, messages)}</p>{/if}

    {#if needCountry && !view}
      <section class="card">
        <h2>{copy.confirmCountry}</h2>
        <label>{copy.countryCode}<input bind:value={country} maxlength="2" placeholder={copy.countryExample} /></label>
        <button type="button" disabled={busy || !/^[A-Za-z]{2}$/u.test(country)}
          onclick={() => run(() => client.claim(orderId, country.toUpperCase()))}>{copy.claim}</button>
      </section>
    {/if}

    {#if view && showCloudForm}
      <section class="card">
        <h2>{copy.cloud}</h2>
        <p class="hint">{copy.hostRequirements}</p>
        <div class="choices">
          {#each Object.entries(providerGuides) as [id, guide] (id)}
            <button type="button" class:selected={provider === id} disabled={guide.comingSoon && !view.authorization?.[id as Provider]}
              onclick={() => selectProvider(id as Provider)}>{cloudGuide.providerName(id as Provider, guide.name)}{guide.comingSoon ? copy.comingSoon : ""}</button>
          {/each}
        </div>
        <label>{copy.region}
          <select bind:value={region}>
            {#each cloudRegions[provider] as entry (entry.id)}<option value={entry.id}>{copy.regionOption(cloudGuide.regionName(entry.id, entry.label), entry.id)}</option>{/each}
          </select>
        </label>
        <label>{copy.size}
          <select bind:value={size}>
            {#each Object.entries(cloudSizes) as [id, spec] (id)}
              <option value={id}>{copy.sizeOption(id, spec.vcpu, spec.ramGb, spec.diskGb)}</option>
            {/each}
          </select>
        </label>
        {#if provider === "oci"}
          <label>{copy.architecture}
            <select bind:value={architecture}>
              <option value="amd64">{copy.amd64}</option>
              <option value="arm64">{copy.arm64}</option>
            </select>
          </label>
        {/if}
        {#if mainland}
          <label>{copy.domain}<input bind:value={domain} placeholder="ck.example.cn" /></label>
          <label class="check"><input type="checkbox" bind:checked={icpFiled} />{copy.icpFiled}</label>
          <p class="hint">{copy.icpHint}</p>
        {/if}
        {#if providerGuides[provider].comingSoon}
          <p class="hint">{copy.preflightEstimate}</p>
        {:else}
          <p class="hint">{copy.estimatedCost(estimateMonthlyUsd(size, copy.budget))}</p>
        {/if}
        <button type="button" disabled={busy || (mainland && (!domain.trim() || !icpFiled))} onclick={saveCloud}>{copy.continue}</button>
      </section>
    {/if}

    {#if view && awaitingCredentials && view.cloud}
      {@const guide = providerGuides[view.cloud.provider]}
      <section class="card">
        <h2><KeyRound size={15} />{copy.authorize(cloudGuide.providerName(view.cloud.provider, guide.name))}</h2>
        {#if authorization && view.authorization}
          <ol>{#each cloudGuide.steps(view.cloud.provider, orderId, view.authorization, authorization) as step (step)}<li>{step}</li>{/each}</ol>
          {#if authorization.url}<a href={authorization.url} target="_blank" rel="noopener noreferrer">{copy.openCloudFormation}</a>{/if}
        {:else}
          <p class="hint">{copy.cloudUnavailable}</p>
        {/if}
        {#if view.credentialsExpired}<p class="error">{copy.expired}</p>{/if}
        {#each guide.fields as field (field.key)}
          <label>{cloudGuide.fieldName(view.cloud.provider, field.key, field.label)}
            <input type={field.sensitive ? "password" : "text"} autocomplete="off" spellcheck="false" bind:value={credential[field.key]} />
          </label>
        {/each}
        {#if authorization?.script}<pre class="command">{authorization.script}</pre>{/if}
        <p class="hint"><ShieldCheck size={13} />{copy.encryption}</p>
        <div class="actions">
          <button type="button" disabled={busy || !authorization || guide.fields.some((field) => !credential[field.key]?.trim())} onclick={uploadCredential}>{copy.submitCredentials}</button>
          <button type="button" class="ghost" disabled={busy} onclick={() => { editingCloud = true; }}>{copy.changeCloud}</button>
        </div>
      </section>
    {/if}

    {#if view?.preflightPending}
      <section class="card"><h2>{copy.preflightRunning}</h2><p class="hint">{copy.preflightHint}</p></section>
    {/if}

    {#if view?.state === "preflight_failed" && view.failure && !editingCloud}
      <section class="card">
        <h2>{copy.preflightFailed}</h2>
        <p class="error">{messages.failures[view.failure]}</p>
        {#if view.permissions?.missing.length}<p>{copy.permissions(view.permissions.missing.join(language === "en" ? ", " : "、"))}</p>{/if}
        {#if view.permissions?.excess}
          <p>{view.cloud?.provider === "hetzner" ? copy.hetznerExcess : copy.excess}</p>
        {/if}
        <button type="button" disabled={busy} onclick={() => { editingCloud = true; }}>{copy.retryConfig}</button>
      </section>
    {/if}

    {#if view?.state === "plan_ready" && view.plan && view.planHash && !editingCloud}
      {@const plan = view.plan}
      {@const planHash = view.planHash}
      <section class="card">
        <h2>{copy.plan}</h2>
        {#if plan.provisioning}
          <p>{plan.provisioning.zone} · {plan.provisioning.instanceType} · {view.cloud?.provider === "hetzner" ? copy.atLeast : ""}{plan.provisioning.diskGb} GiB SSD</p>
          {#if plan.provisioning.architecture}<p>{copy.planArchitecture(plan.provisioning.architecture)}</p>{/if}
        {/if}
        <ul>{#each plan.resources as resource (resource.kind)}<li>{resource.kind} × {resource.quantity}</li>{/each}</ul>
        {#if plan.inbound.length}
          <p>{copy.inbound(plan.inbound.map((rule) => `${rule.protocol} ${rule.from}-${rule.to} ← ${rule.source}`).join(language === "en" ? "; " : "；"))}</p>
        {/if}
        <p>{copy.monthlyEstimate((plan.monthlyCost.minorUnits / 100).toFixed(2), plan.monthlyCost.currency)}</p>
        {#each plan.warnings ?? [] as warning (warning)}
          <p class="hint">{messages.warnings[warning]}</p>
        {/each}
        <p class="hint">{copy.planDigest(planHash.slice(0, 12))}</p>
        <h3>{copy.terms(view.terms.version)}</h3>
        <pre class="terms">{view.terms.text}</pre>
        <label class="check"><input type="checkbox" bind:checked={agreed} />{copy.agree}</label>
        <div class="actions">
          <button type="button" disabled={busy || !agreed}
            onclick={() => run(() => client.consent(orderId, { planHash, termsVersion: view!.terms.version, termsHash: view!.terms.hash }))}>{copy.provision}</button>
          <button type="button" class="ghost" disabled={busy} onclick={() => { editingCloud = true; }}>{copy.changeConfig}</button>
        </div>
      </section>
    {/if}

    {#if (view?.state === "completed" || view?.state === "rolled_back") && view.plan?.provisioning}
      <section class="card">
        <h2>{copy.revoke}</h2>
        {#if view.cloud && providerGuides[view.cloud.provider].comingSoon}
          <p>{cloudGuide.revocation(view.cloud.provider, orderId, view.plan.provisioning.revokeCommand)}</p>
        {:else}
          <p>{copy.revokeCommand}</p>
          <pre class="command">{view.plan.provisioning.revokeCommand}</pre>
        {/if}
      </section>
    {/if}

    {#if view?.state === "completed"}
      <DeliveryPullAgentCard agent={view.pullAgent} {busy} paid={view.paymentStatus === "paid"}
        onconfigure={(fingerprint) => run(() => client.configurePullAgent(orderId, fingerprint))} />
      {#key view.upgrade?.id}
        <DeliveryUpgradeCard upgrade={view.upgrade} {busy} paid={view.paymentStatus === "paid"} pullEnabled={view.pullAgent?.enabled ?? false}
          onbook={(upgrade, window) => { void run(() => client.bookUpgrade(orderId, { id: upgrade.id, manifest: upgrade.manifest, window })); }}
          onconfirm={(upgrade, window) => { void run(() => client.confirmUpgrade(orderId, { id: upgrade.id, window })); }} />
      {/key}
    {/if}

    {#if view?.state === "failed"}
      <section class="card">
        <h2>{copy.deliveryFailed}</h2>
        {#if view.failure}<p class="error">{messages.failures[view.failure]}</p>{/if}
        {#if view.canRecover}
          <div class="actions">
            <button type="button" disabled={busy} onclick={() => run(() => client.recover(orderId, "retry"))}>{copy.retryCheckpoint}</button>
            <button type="button" class="ghost" disabled={busy} onclick={() => run(() => client.recover(orderId, "rollback"))}>{copy.rollBack}</button>
          </div>
        {/if}
      </section>
    {/if}
  </main>
</div>

<style>
  .delivery-page { min-height: 100vh; background: var(--bg); color: var(--text-1); }
  .topbar { display: flex; align-items: center; gap: 12px; padding: 12px 20px; border-bottom: 1px solid var(--border); }
  .back, button { display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface-2); color: var(--text-1); font-size: 13px; cursor: pointer; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  button.selected { border-color: var(--primary); color: var(--primary); }
  button.ghost { background: transparent; color: var(--text-2); }
  .brand { display: flex; align-items: center; gap: 8px; color: var(--primary); font-size: 13px; }
  .content { max-width: 720px; margin: 0 auto; padding: 28px 20px; display: grid; gap: 16px; }
  .hero h1 { font-size: 20px; }
  .hero p, .hint { margin-top: 6px; color: var(--text-2); font-size: 13px; display: flex; align-items: center; gap: 5px; }
  .card { display: grid; gap: 12px; padding: 20px 22px; border: 1px solid var(--border); border-radius: 17px; background: var(--surface-2); }
  .card h2 { display: flex; align-items: center; gap: 6px; font-size: 15px; }
  .card h3 { font-size: 13px; }
  label { display: grid; gap: 5px; font-size: 12px; color: var(--text-2); }
  label.check { display: flex; align-items: center; gap: 6px; }
  input, select { padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text-1); font-size: 13px; }
  .choices, .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .terms { white-space: pre-wrap; font-size: 12px; color: var(--text-2); }
  .command { overflow-x: auto; font-size: 12px; color: var(--text-2); }
  .error { color: var(--danger, #b42318); font-size: 13px; }
  ol, ul { padding-left: 18px; font-size: 13px; display: grid; gap: 4px; }
</style>
