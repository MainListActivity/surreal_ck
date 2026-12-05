<script lang="ts">
  import { officeCatalog, officeError, officeGeneratedText } from "../lib/i18n/office";
  import { getSurreal } from "../lib/surreal";
  import { isWorkspaceAdmin } from "../lib/permissions.svelte";
  import { readOfficeDdl, decideOfficeDdl, reconcileOfficeDdl, type OfficeDdlIntent } from "../lib/office-ddl";
  import { DDL_TERMINAL } from "@surreal-ck/shared/office-ddl";

  let { id, onresolved }: { id: string; onresolved?: () => Promise<void> } = $props();
  let intent = $state<OfficeDdlIntent | null>(null);
  let error = $state<string | null>(null);
  let busy = $state(false);
  let generation = 0;
  const admin = $derived(isWorkspaceAdmin());
  // 每个请求绑定打开时的连接；卸载/换 workspace 后迟到结果不更新新界面。
  $effect(() => {
    const target = id;
    generation += 1;
    busy = false;
    const conn = getSurreal();
    let disposed = false;
    let stop: (() => void) | undefined;
    intent = null;
    error = null;
    const refresh = async () => {
      try {
        const next = await readOfficeDdl(conn, target);
        if (!disposed) intent = next;
      } catch (cause) {
        if (!disposed) error = officeError($officeCatalog.language, copy.ddlLoadFailed, cause);
      }
    };
    const lifetime = new AbortController();
    void conn.liveTable("office_ddl_intent", () => void refresh(), {
      signal: lifetime.signal,
      onSubscribed: () => void refresh(),
    }).then((unsubscribe) => {
      if (disposed) unsubscribe(); else stop = unsubscribe;
    }).catch((cause: unknown) => {
      if (!disposed) error = officeError($officeCatalog.language, copy.ddlLoadFailed, cause);
    });
    void refresh();
    return () => { disposed = true; lifetime.abort(); stop?.(); };
  });

  async function act(action: "approve" | "reject" | "reconcile") {
    if (!intent || busy) return;
    if (action === "approve" && !window.confirm(copy.confirmDdl)) return;
    busy = true;
    error = null;
    const target = id;
    const conn = getSurreal();
    const started = generation;
    try {
      const next = action === "reconcile"
        ? await reconcileOfficeDdl(conn, target)
        : await decideOfficeDdl(conn, target, action);
      if (started !== generation || target !== id || conn !== getSurreal()) return;
      intent = next;
      if (DDL_TERMINAL.has(next.status)) await onresolved?.();
    } catch (cause) {
      if (started === generation) error = officeError($officeCatalog.language, copy.ddlActionFailed, cause);
    } finally { if (started === generation) busy = false; }
  }

  const copy = $derived($officeCatalog.messages);
</script>

<section aria-label={copy.ddlApproval}>
  {#if intent}
    <strong>{copy.ddlStatus[intent.status]}</strong>
    <p>{copy.ddlReason(officeGeneratedText(id, intent.rationale, copy))}</p>
    <p>{copy.ddlImpact(officeGeneratedText(id, intent.impact, copy))}</p>
    <pre aria-label={copy.actualDdl}>{intent.sql}</pre>
    {#if intent.result}<p>{copy.ddlResult($officeCatalog.language === "zh" ? String(intent.result.message ?? intent.result.outcome ?? "") : copy.ddlStatus[intent.status])}</p>{/if}
    {#if admin && (intent.status === "requested" || intent.status === "approved")}
      <button disabled={busy} onclick={() => void act("approve")}>{copy.approveDdl}</button>
      <button disabled={busy} onclick={() => void act("reject")}>{copy.rejectDdl}</button>
    {:else if admin && (intent.status === "executing" || intent.status === "ambiguous")}
      <p>{copy.reconcileHint}</p>
      <button disabled={busy} onclick={() => void act("reconcile")}>{copy.reconcileDdl}</button>
    {:else if !admin}
      <p>{copy.ddlAdminOnly}</p>
    {/if}
  {:else if !error}<p>{copy.loadingDdl}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
</section>

<style>
  section { display: grid; gap: 6px; }
  p { margin: 0; overflow-wrap: anywhere; }
  pre { margin: 0; padding: 8px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--soft); }
  button { padding: 6px; border: 1px solid var(--border); border-radius: 5px; background: var(--surface); color: var(--text-1); cursor: pointer; }
  [role="alert"] { color: var(--error); }
</style>
