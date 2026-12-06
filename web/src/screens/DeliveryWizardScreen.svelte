<script lang="ts">
  import { onMount } from "svelte";
  import DeliveryPullAgentCard from "./DeliveryPullAgentCard.svelte";
  import DeliveryUpgradeCard from "./DeliveryUpgradeCard.svelte";
  import { ArrowLeft, Cloud as CloudIcon, KeyRound, ShieldCheck } from "@lucide/svelte";
  import { locale } from "../lib/i18n/locale";
  import { cloudAuthorization, cloudGrantSchemas } from "@surreal-ck/shared/delivery-cloud-authorization";
  import { cloudRegions, cloudSizes, isMainlandRegion, type DeliveryOrderView } from "@surreal-ck/shared/delivery-order";
  import {
    createDeliveryClient, DeliveryApiError, DeliveryUploadError, estimateMonthlyUsd, failureLabels, providerGuides, stateLabels, submitCredential,
    preflightWarningLabels,
    type Cloud, type Provider,
  } from "../lib/delivery/wizard";

  let { orderId, onback }: { orderId: string; onback?: () => void } = $props();

  const client = createDeliveryClient();
  const POLL_MS = 5_000;
  const configurable = new Set(["paid", "credentials_pending", "preflight_failed", "plan_ready"]);

  let view = $state<DeliveryOrderView | null>(null);
  let needCountry = $state(false);
  let country = $state("");
  let error = $state("");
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

  function message(cause: unknown): string {
    if (cause instanceof DeliveryApiError) return cause.message;
    if (cause instanceof DeliveryUploadError) return "凭证上传失败，请重新提交";
    return "交付订单请求失败，请稍后重试";
  }

  async function run(action: () => Promise<DeliveryOrderView | void>) {
    busy = true;
    error = "";
    try {
      const next = await action();
      if (next) view = next;
    } catch (cause) {
      error = message(cause);
    } finally {
      busy = false;
    }
  }

  async function load() {
    try {
      view = await client.load(orderId);
    } catch (cause) {
      if (!(cause instanceof DeliveryApiError) || cause.status !== 404) {
        error = message(cause);
        return;
      }
      try {
        view = await client.claim(orderId);
      } catch (claimError) {
        if (claimError instanceof DeliveryApiError && claimError.code === "delivery-country-required") needCountry = true;
        else error = message(claimError);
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
        error = "请核对本单授权标识的格式。";
        return;
      }
      const ticket = await client.issueUpload(orderId);
      await submitCredential(ticket, grant.data);
      credential = {};
      return client.load(orderId);
    });
  }

  onMount(() => {
    void load();
    const timer = window.setInterval(() => {
      if (view && document.visibilityState === "visible" && !busy) void client.load(orderId).then((next) => { view = next; }, () => {});
    }, POLL_MS);
    return () => window.clearInterval(timer);
  });
</script>

<div class="delivery-page">
  <header class="topbar">
    <button class="back" type="button" onclick={() => onback?.()}><ArrowLeft size={14} />返回</button>
    <span class="brand"><CloudIcon size={15} />私有云一键交付</span>
  </header>

  <main class="content">
    <section class="hero">
      <h1>订单 {orderId}</h1>
      {#if view}<p>{stateLabels[view.state]}{view.paymentStatus === "reversed" ? "（付款已撤销，交付已停止）" : ""}</p>{/if}
    </section>

    {#if error}<p class="error" role="alert">{error}</p>{/if}

    {#if needCountry && !view}
      <section class="card">
        <h2>确认账单国家或地区</h2>
        <label>两位国家代码<input bind:value={country} maxlength="2" placeholder="例如 US、DE、CN" /></label>
        <button type="button" disabled={busy || !/^[A-Za-z]{2}$/u.test(country)}
          onclick={() => run(() => client.claim(orderId, country.toUpperCase()))}>认领订单</button>
      </section>
    {/if}

    {#if view && showCloudForm}
      <section class="card">
        <h2>选择云环境</h2>
        <p class="hint">{$locale === "en"
          ? "Bring your own server with Ubuntu 22.04/24.04, Debian 12, RHEL 9, Rocky Linux 9 or AlmaLinux 9 on x86_64 or aarch64. EL9 support has been validated in containers. Coordinate host acceptance with the delivery team."
          : "自带服务器可用 Ubuntu 22.04 / 24.04、Debian 12、RHEL 9、Rocky Linux 9 或 AlmaLinux 9，支持 x86_64 和 aarch64。EL9 已完成容器验证，真实主机须由交付团队验收。"}</p>
        <div class="choices">
          {#each Object.entries(providerGuides) as [id, guide] (id)}
            <button type="button" class:selected={provider === id} disabled={guide.comingSoon && !view.authorization?.[id as Provider]}
              onclick={() => selectProvider(id as Provider)}>{guide.name}{guide.comingSoon ? "（即将推出）" : ""}</button>
          {/each}
        </div>
        <label>地域
          <select bind:value={region}>
            {#each cloudRegions[provider] as entry (entry.id)}<option value={entry.id}>{entry.label}（{entry.id}）</option>{/each}
          </select>
        </label>
        <label>规格
          <select bind:value={size}>
            {#each Object.entries(cloudSizes) as [id, spec] (id)}
              <option value={id}>{id} · {spec.vcpu} vCPU / {spec.ramGb} GB 内存 / {spec.diskGb} GB 磁盘</option>
            {/each}
          </select>
        </label>
        {#if provider === "oci"}
          <label>处理器架构
            <select bind:value={architecture}>
              <option value="amd64">AMD E4（amd64）</option>
              <option value="arm64">Ampere A1（arm64）</option>
            </select>
          </label>
        {/if}
        {#if mainland}
          <label>应用域名<input bind:value={domain} placeholder="ck.example.cn" /></label>
          <label class="check"><input type="checkbox" bind:checked={icpFiled} />该域名已完成 ICP 备案</label>
          <p class="hint">请使用您已备案的域名，或将地域改为香港。</p>
        {/if}
        {#if providerGuides[provider].comingSoon}
          <p class="hint">预检后按所选地域及规格显示月费预估，以云账单为准。</p>
        {:else}
          <p class="hint">预估云费用：{estimateMonthlyUsd(size)}</p>
        {/if}
        <button type="button" disabled={busy || (mainland && (!domain.trim() || !icpFiled))} onclick={saveCloud}>保存并继续</button>
      </section>
    {/if}

    {#if view && awaitingCredentials && view.cloud}
      {@const guide = providerGuides[view.cloud.provider]}
      <section class="card">
        <h2><KeyRound size={15} />授权 {guide.name} 账户</h2>
        {#if authorization}
          <ol>{#each authorization.steps as step (step)}<li>{step}</li>{/each}</ol>
          {#if authorization.url}<a href={authorization.url} target="_blank" rel="noopener noreferrer">打开 CloudFormation</a>{/if}
        {:else}
          <p class="hint">该云尚未开放自动开通，请选择其他云环境。</p>
        {/if}
        {#if view.credentialsExpired}<p class="error">上次提交的凭证已过期并被擦除，请重新提交。</p>{/if}
        {#each guide.fields as field (field.key)}
          <label>{field.label}
            <input type={field.sensitive ? "password" : "text"} autocomplete="off" spellcheck="false" bind:value={credential[field.key]} />
          </label>
        {/each}
        {#if authorization?.script}<pre class="command">{authorization.script}</pre>{/if}
        <p class="hint"><ShieldCheck size={13} />凭证在浏览器内用 age 加密后直接提交给交付服务；本站不接收明文。72 小时内未确认或订单结束即擦除。</p>
        <div class="actions">
          <button type="button" disabled={busy || !authorization || guide.fields.some((field) => !credential[field.key]?.trim())} onclick={uploadCredential}>加密并提交</button>
          <button type="button" class="ghost" disabled={busy} onclick={() => { editingCloud = true; }}>更换云环境</button>
        </div>
      </section>
    {/if}

    {#if view?.preflightPending}
      <section class="card"><h2>正在预检</h2><p class="hint">交付服务正在只读核验权限、配额和地域，完成后此页自动更新。</p></section>
    {/if}

    {#if view?.state === "preflight_failed" && view.failure && !editingCloud}
      <section class="card">
        <h2>预检未通过</h2>
        <p class="error">{failureLabels[view.failure]}</p>
        {#if view.permissions?.missing.length}<p>请补齐以下权限：{view.permissions.missing.join("、")}</p>{/if}
        {#if view.permissions?.excess}
          <p>{view.cloud?.provider === "hetzner" ? "请为本单使用空项目，并使用该项目的 API token 与 S3 凭证。"
            : "检测到超出本单范围的授权，请按指引收窄后重试。"}</p>
        {/if}
        <button type="button" disabled={busy} onclick={() => { editingCloud = true; }}>调整后重新提交</button>
      </section>
    {/if}

    {#if view?.state === "plan_ready" && view.plan && view.planHash && !editingCloud}
      {@const plan = view.plan}
      {@const planHash = view.planHash}
      <section class="card">
        <h2>开通计划</h2>
        {#if plan.provisioning}
          <p>{plan.provisioning.zone} · {plan.provisioning.instanceType} · {view.cloud?.provider === "hetzner" ? "至少 " : ""}{plan.provisioning.diskGb} GiB SSD</p>
          {#if plan.provisioning.architecture}<p>发布包架构 {plan.provisioning.architecture}</p>{/if}
        {/if}
        <ul>{#each plan.resources as resource (resource.kind)}<li>{resource.kind} × {resource.quantity}</li>{/each}</ul>
        {#if plan.inbound.length}
          <p>入站规则：{plan.inbound.map((rule) => `${rule.protocol} ${rule.from}-${rule.to} ← ${rule.source}`).join("；")}</p>
        {/if}
        <p>预估月费：{(plan.monthlyCost.minorUnits / 100).toFixed(2)} {plan.monthlyCost.currency}（按 100 GiB 备份存储估算，以云账单为准）</p>
        {#each plan.warnings ?? [] as warning (warning)}
          <p class="hint">{preflightWarningLabels[warning]}</p>
        {/each}
        <p class="hint">计划摘要 {planHash.slice(0, 12)}…</p>
        <h3>授权条款（版本 {view.terms.version}）</h3>
        <pre class="terms">{view.terms.text}</pre>
        <label class="check"><input type="checkbox" bind:checked={agreed} />我已阅读并同意按上述计划代为开通</label>
        <div class="actions">
          <button type="button" disabled={busy || !agreed}
            onclick={() => run(() => client.consent(orderId, { planHash, termsVersion: view!.terms.version, termsHash: view!.terms.hash }))}>确认开通</button>
          <button type="button" class="ghost" disabled={busy} onclick={() => { editingCloud = true; }}>修改配置</button>
        </div>
      </section>
    {/if}

    {#if (view?.state === "completed" || view?.state === "rolled_back") && view.plan?.provisioning}
      <section class="card">
        <h2>撤销本单云授权</h2>
        {#if view.cloud && providerGuides[view.cloud.provider].comingSoon}
          <p>{view.plan.provisioning.revokeCommand}</p>
        {:else}
          <p>请在目标云账户执行以下命令，并核对交付身份已失去本单访问权限。</p>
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
        <h2>交付失败</h2>
        {#if view.failure}<p class="error">{failureLabels[view.failure]}</p>{/if}
        {#if view.canRecover}
          <div class="actions">
            <button type="button" disabled={busy} onclick={() => run(() => client.recover(orderId, "retry"))}>从检查点重试</button>
            <button type="button" class="ghost" disabled={busy} onclick={() => run(() => client.recover(orderId, "rollback"))}>回滚已创建资源</button>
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
