<script lang="ts">
  import { pullAgentRegistration, type PullAgentRegistration, type PullAgentStatus } from "@surreal-ck/shared/delivery-pull-agent";
  import { locale, localeTag } from "../lib/i18n/locale";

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
  const copy = $derived($locale === "en" ? {
    title: "Pull upgrade agent", enabled: "Enabled", disabled: "Disabled",
    waiting: "Waiting for heartbeat", online: "Online", offline: "Offline",
    heartbeat: "Last heartbeat", pull: "Last release check", receipt: "Last upgrade receipt", none: "None yet",
    guide: "Paste the SHA-256 fingerprints printed by the agent on your server.",
    fingerprint: "Agent fingerprints", enable: "Enable agent", disable: "Disable agent",
    checks: { verified: "Signature verified", release_invalid: "Invalid signed release",
      release_expired: "Release metadata expired", unavailable: "Release source unavailable" },
    reports: { upgraded: "Upgraded", refused: "Upgrade refused", rolled_back: "Rolled back",
      manual_confirmation: "Awaiting manual recovery confirmation", expired: "Maintenance window ended" },
  } : {
    title: "拉取式升级代理", enabled: "已启用", disabled: "已停用",
    waiting: "等待心跳", online: "在线", offline: "离线",
    heartbeat: "最近心跳", pull: "最近清单校验", receipt: "最近升级回执", none: "暂无",
    guide: "粘贴客户主机上代理输出的 SHA-256 指纹。",
    fingerprint: "代理指纹", enable: "启用代理", disable: "停用代理",
    checks: { verified: "签名已通过", release_invalid: "发布清单无效",
      release_expired: "发布清单已过期", unavailable: "发布源暂不可用" },
    reports: { upgraded: "升级完成", refused: "升级被拒绝", rolled_back: "已切回原版本",
      manual_confirmation: "等待人工确认恢复", expired: "维护窗口已结束" },
  });
  const date = $derived(new Intl.DateTimeFormat(localeTag($locale), { dateStyle: "medium", timeStyle: "short" }));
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
    <div><dt>{copy.pull}</dt><dd>{agent?.lastPull ? `${copy.checks[agent.lastPull.result]} · ${date.format(new Date(agent.lastPull.at))}` : copy.none}</dd></div>
    <div><dt>{copy.receipt}</dt><dd>{agent?.lastReceipt
      ? `${copy.reports[agent.lastReceipt.report.status]} · ${date.format(new Date(agent.lastReceipt.report.finishedAt))}` : copy.none}</dd></div>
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
