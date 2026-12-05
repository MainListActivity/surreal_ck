<script lang="ts">
  import keyScript from "@surreal-ck/shared/delivery-ssh-key.sh?raw";
  import grantScript from "@surreal-ck/shared/delivery-upgrade-access.sh?raw";
  import {
    maintenanceWindow, upgradeProbePath, type DeliveryUpgrade, type MaintenanceWindow, type UpgradeReport,
  } from "@surreal-ck/shared/delivery-upgrade";

  import { locale } from "../lib/i18n/locale";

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
  const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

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

  const stateLabels: Record<DeliveryUpgrade["state"], string> = {
    offered: "开放预约", awaiting_access: "等待重新授权", scheduled: "已预约，等待维护窗口", upgrading: "正在升级",
    upgraded: "升级完成", refused: "升级未执行", rolled_back: "已切回原版本", manual_confirmation: "等待人工确认恢复",
    expired: "维护窗口已结束", recovery_confirmed: "已确认恢复",
  };
  const reasonLabels: Record<NonNullable<UpgradeReport["reason"]>, string> = {
    window_closed: "维护窗口已关闭或剩余时间不足", release_invalid: "发布清单签名或目标版本校验未通过",
    license_ineligible: "许可证无效或升级权益未覆盖目标发布日期", ssh_unavailable: "临时 SSH 授权不可用",
    source_mismatch: "当前安装与发布清单支持的升级路径不匹配", image_mismatch: "镜像或发布附件摘要校验未通过",
    backup_unavailable: "未取得可恢复的快照回执", activation_failed: "切换版本时失败", health_failed: "目标版本健康检查未通过",
    admin_login_failed: "未完成管理员登录验收", interrupted: "执行中断，需要核对主机实际状态", rollback_failed: "自动切回未通过验收",
    release_expired: "签名发布清单已过期", downgrade: "目标发布序号不高于当前版本",
  };
</script>

<section class="card">
  <h2>预约升级</h2>
  {#if !upgrade}
    <p>交付服务提供目标版本后，即可选择维护窗口。</p>
  {:else}
    <p><strong>{upgrade.release.name}</strong> · {upgrade.release.publishedAt} 发布 · {stateLabels[upgrade.state]}</p>
    {#if "transport" in upgrade}
      <p>{$locale === "en" ? "Pull upgrade via the customer host agent" : "由客户主机上的代理拉取升级"}</p>
    {/if}
    {#if upgrade.release.migration !== "none"}
      <p>此版本涉及{upgrade.release.migration === "schema" ? "数据库 schema" : "数据格式"}迁移。发生故障时需按发布手册由人工恢复。</p>
      {#if upgrade.release.recoveryGuide}
        <a href={upgrade.release.recoveryGuide} target="_blank" rel="noopener noreferrer">查看版本恢复手册</a>
      {/if}
    {/if}
    {#if upgrade.state === "offered" && paid}
      <p>升级期间应用会短暂离线。下方时间使用 {timezone}。</p>
      <label>窗口开始<input type="datetime-local" bind:value={startsAt} /></label>
      <label>窗口结束<input type="datetime-local" bind:value={endsAt} /></label>
      {#if "transport" in upgrade && !pullEnabled}
        <p>{$locale === "en" ? "Enable the pull agent before booking this window." : "请先启用拉取代理，再预约此窗口。"}</p>
      {/if}
      <button type="button" disabled={busy || !window || ("transport" in upgrade && !pullEnabled)}
        onclick={() => { if (upgrade && window) onbook(upgrade, window); }}>
        {"transport" in upgrade ? ($locale === "en" ? "Book and authorize pull upgrade" : "确认窗口并授权拉取升级") : "确认维护窗口"}
      </button>
    {/if}
    {#if upgrade.window}
      <p>维护窗口 {date.format(new Date(upgrade.window.startsAt))} 至 {date.format(new Date(upgrade.window.endsAt))}（{timezone}）</p>
      {#if upgrade.state === "awaiting_access" && paid && "access" in upgrade}
        <p>通过您自己的运维通道，在客户主机上下载并执行本次授权脚本。SSH 账号为 {upgrade.access.user}，仅开放 {upgrade.access.source} 到 TCP 22。使用云防火墙时，同步为此来源设置在窗口结束时撤销的入站访问。</p>
        <button type="button" onclick={downloadGrant}>下载临时 SSH 授权脚本</button>
        <pre>{grantCommand(upgrade, upgrade.window)}</pre>
        <label class="check"><input type="checkbox" bind:checked={authorized} />我已为本次维护窗口重新授予临时 SSH 访问</label>
        <button type="button" disabled={busy || !authorized} onclick={() => { if (upgrade?.window) onconfirm(upgrade, upgrade.window); }}>确认授权并预约升级</button>
      {:else if upgrade.state === "upgrading"}
        <p>目标版本启动后，请在客户实例上完成管理员登录验收。</p>
        <a href={`https://${upgrade.appDomain}${upgradeProbePath(upgrade.id)}`} target="_blank" rel="noopener noreferrer">打开管理员登录验收</a>
      {/if}
    {/if}
    {#if upgrade.report}
      {@const report = upgrade.report}
      {#if report.reason}<p>{reasonLabels[report.reason]}</p>{/if}
      {#if report.backup}<p>已回读验证快照 {report.backup.object}（{date.format(new Date(report.backup.verifiedAt))}）</p>{/if}
      {#if "cleanup" in report}
        <p>SSH 公钥 {report.cleanup.publicKeyRemoved ? "已移除" : "待核对"} · TCP 22 临时规则 {report.cleanup.port22Closed ? "已关闭" : "待核对"}</p>
        {#if !report.cleanup.publicKeyRemoved || !report.cleanup.port22Closed}
          <p>请通过您自己的运维通道核对到期清理，并撤回云防火墙的临时访问规则。</p>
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
