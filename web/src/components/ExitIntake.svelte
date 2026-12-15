<script lang="ts">
  import { authFetch } from "../lib/api";
  import { getToken, parseUserFromToken } from "../lib/auth";
  let { subject, slug, zh }: { subject: string; slug?: string; zh: boolean } = $props();
  type ResponseView = {
    policy: { coolingDays: number | null; retentionDays: number | null; custodianRoles: string[] | null };
    receipt: null | { caseKey: string; receivedAt: string; dueAt: string; coolingUntil: string | null;
      respondedAt: string | null; withdrawnAt: string | null; decision: string | null; status: "accepted" | "responded" | "withdrawn" };
  };
  let view = $state<ResponseView | null>(null);
  let busy = $state(false);
  let failed = $state(false);
  let confirmed = $state(false);
  const text = (cn: string, en: string) => zh ? cn : en;
  const pending = $derived(text("待定", "Pending policy"));
  async function send(action: "status" | "request" | "withdraw") {
    if (busy || (action === "request" && !confirmed)) return;
    busy = true;
    failed = false;
    confirmed = false;
    try {
      if (parseUserFromToken(getToken())?.subject !== subject) throw new Error();
      const operation = action === "status" ? { action } : action === "request"
        ? { action, confirmed: true, previous: view?.receipt?.caseKey ?? null }
        : { action, caseKey: view?.receipt?.caseKey };
      const target = slug ? { kind: "workspace", slug } : { kind: "account" };
      const response = await authFetch("/api/exit-intake", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ target, operation }),
      });
      if (!response.ok || parseUserFromToken(getToken())?.subject !== subject) throw new Error();
      view = await response.json();
    } catch {
      view = null;
      failed = true;
    } finally {
      busy = false;
    }
  }
</script>

<details>
  <summary>{slug ? text("工作区删除申请", "Workspace deletion request") + " · " + slug : text("账号注销申请", "Account closure request")}</summary>
  <p>{text("这里只登记请求，不取消订阅、不删除数据。附件原件保留，会议存证另行保全。运营答复前可撤回，冷静期结束不自动执行。", "Intake only. No cancellation or deletion. Attachments are retained; meeting evidence is preserved separately. Withdraw before a response. Nothing runs automatically after cooling.")}</p>
  <button type="button" disabled={busy} onclick={() => send("status")}>{text("查看政策与申请状态", "Check policy and status")}</button>
  <div aria-live="polite">
    {#if failed}<p role="alert">{text("结果未确认，请重新查询状态。", "Result unconfirmed. Check status again.")}</p>{/if}
    {#if view}
      <p>{text("冷静期（天）", "Cooling days")}: {view.policy.coolingDays ?? pending} · {text("附件保留天数", "Attachment retention days")}: {view.policy.retentionDays ?? pending} · {text("保管角色", "Custodians")}: {view.policy.custodianRoles?.join(", ") ?? pending}</p>
      {#if view.receipt}
        {@const r = view.receipt}
        <p>{text("受理编号", "Request ID")}: {r.caseKey} · {r.receivedAt}<br/>
          {text("冷静期截至", "Cooling until")}: {r.coolingUntil ?? pending}<br/>
          {text("答复期限", "Response due")}: {r.dueAt}</p>
        {#if r.withdrawnAt}<p>{text("已撤回", "Withdrawn")}: {r.withdrawnAt}</p>{/if}
        {#if r.respondedAt}<p>{text("已答复，非删除证明", "Answered, not proof of deletion")}: {r.decision} · {r.respondedAt}</p>{/if}
      {/if}
    {/if}
  </div>
  {#if view?.receipt?.status === "accepted"}
    <button type="button" disabled={busy} onclick={() => send("withdraw")}>{text("撤回申请", "Withdraw request")}</button>
  {:else if view}
    <label><input type="checkbox" bind:checked={confirmed} disabled={busy} />{text("确认提交申请，仅限上述对象", "Request review for this target only")}</label>
    <button type="button" disabled={!confirmed || busy} onclick={() => send("request")}>{text("提交申请", "Submit request")}</button>
  {/if}
</details>

<style>
  details { margin-block: 1rem; overflow-wrap: anywhere; }
  summary { cursor: pointer; font-weight: 600; }
  p { margin-block: .65rem; }
  button { margin: .5rem 0; border: 1px solid currentColor; border-radius: .5rem; padding: .5rem .75rem; }
  label { display: block; }
</style>
