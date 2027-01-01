<script lang="ts">
  import { hostedProviderLink } from "../../lib/provider-links";
  import { pickerReady } from "../../lib/startup-rum";
  import { onMount } from "svelte";
  import Logo from "../../components/Logo.svelte";
  import InviteVerificationHint from "../../components/InviteVerificationHint.svelte";
  import WorkspaceChoiceRows from "../../components/WorkspaceChoiceRows.svelte";
  import WorkspaceAccessRecovery from "../../components/WorkspaceAccessRecovery.svelte";
  import type { WorkspaceListItem } from "@surreal-ck/shared/dto";
  import { freshSessionToken, handleCallback } from "../../lib/auth";
  import { localeTag } from "../../lib/i18n/locale";
  import { authShellCatalog, signInErrorText } from "../../lib/i18n/auth-shell";
  import { startupPickerCopy } from "../../lib/i18n/startup-picker";
  import { workspacePath } from "../../lib/route";
  import { createStartupSession, startupDestination, type InitialStartup, type StartupHandoff } from "../../lib/startup-workspace";
  import {
    isFramed,
    postAuthEmbedMessage,
    sanitizeReturnTo,
  } from "../../lib/auth-embed-protocol";

  let { exchange, onprepare, onselect, onready }: {
    exchange?: ReturnType<typeof handleCallback>;
    onprepare?: (path: string) => void;
    onselect?: () => void;
    onready?: (startup: InitialStartup, current: () => boolean, stale: () => void, empty: boolean) => void;
  } = $props();

  let loginHref = $state("/auth/login");
  let error = $state<string | null>(null);
  let temporarilyUnavailable = $state(false);
  let embeddedDone = $state(false);
  let started = false;
  let disposed = false;
  let startup: ReturnType<typeof createStartupSession>;
  let landing = "";
  let rowSession: ReturnType<typeof createStartupSession>;
  let checking = $state<string | null>(null);
  function cancelRow(reason: "superseded" | "session_changed" | "route_changed" | "caller_abort" | "unmounted" = "superseded"): void {
    rowSession?.cancel(reason);
    rowSession = undefined;
    checking = null;
  }
  let verifying = $state(false);
  let picker = $state(false);
  let rows = $state<WorkspaceListItem[]>([]);
  let issue = $state<"forbidden" | "switchFailed" | "selectionUnknown" | "listFailed" | "sessionExpired" | "membershipInactive" | null>(null);
  let handingOff = false;
  const copy = $derived($authShellCatalog.messages);
  const language = $derived($authShellCatalog.language);
  const workspaceCopy = $derived(startupPickerCopy[language]);

  const path = () => window.location.pathname + window.location.search + window.location.hash;
  const current = () => !disposed && startup?.current() === true && path() === landing;

  function expire(): void {
    const reason = startup && !startup.current() ? "session_changed" : path() !== landing ? "route_changed" : "caller_abort";
    cancelRow(reason);
    startup?.cancel(reason);
    rows = [];
    picker = true;
    verifying = false;
    issue = "sessionExpired";
  }

  function checkGeneration(): void {
    if (startup && !handingOff && !disposed && !current()) expire();
  }

  function handoff(result: StartupHandoff, slug?: string): void {
    if (!startup || !onready || !current()) { expire(); return; }
    handingOff = true;
    // Store no scoped ticket in the callback; App consumes it only on this exact route.
    const finalPath = landing;
    onready(startup.handoff(result, slug, () => path() === finalPath), current, expire, result.kind === "empty");
  }

  async function start(returnTo: string): Promise<void> {
    // The in-app route can mount this view without the top-level handoff. Keep
    // its original redirect; only the full callback entry owns startup.
    if (!onprepare || !onready) { window.location.replace(returnTo); return; }
    const destination = startupDestination(returnTo, window.location.origin);
    startup = destination ? createStartupSession(freshSessionToken) : undefined;
    if (!destination || !startup) { window.location.replace(returnTo); return; }
    // Do not carry the OIDC code, state or a referrer into the application request.
    landing = destination.path;
    window.history.replaceState(null, "", landing);
    verifying = true;
    const pending = startup.request(destination.slug === undefined ? {} : { workspaceSlug: destination.slug });
    onprepare(landing);
    const result = await pending;
    if (disposed) return;
    if (!current() || (result?.kind === "failed" && result.reason === "refresh-failed")) { expire(); return; }
    if (!result) { window.location.replace(landing); return; } // Older origin during rollout.
    // 首次核验失败时不要等待整个 App 下载。仅允许显式重查当前主体的授权列表。
    if (result.kind === "failed") {
      rows = [];
      issue = result.reason === "forbidden" ? "forbidden" : result.reason === "membership-inactive" ? "membershipInactive"
        : result.reason === "result-unknown" ? "selectionUnknown" : "listFailed";
      picker = true;
      verifying = false;
      return;
    }
    if (result.kind === "choices") {
      rows = result.workspaces;
      picker = true;
      verifying = false;
      return;
    }
    handoff(result, destination.slug);
  }

  async function recheckChoices(previousIssue?: "forbidden" | "switchFailed" | "selectionUnknown" | "membershipInactive"): Promise<void> {
    if (!startup || !current()) { expire(); return; }
    cancelRow();
    rows = [];
    verifying = true;
    issue = previousIssue ?? null;
    // Recheck only. Never retry an ambiguous scope request and never auto-open
    // another workspace if the chosen member disappeared while we were signing.
    const response = await startup.request({ listOnly: true });
    if (disposed) return;
    if (!current() || (response?.kind === "failed" && response.reason === "refresh-failed")) { expire(); return; }
    verifying = false;
    if (response?.kind === "choices") rows = response.workspaces;
    else issue = previousIssue ?? "listFailed";
  }

  async function recheckRow(slug: string): Promise<void> {
    if (checking === slug) return;
    if (!current()) { expire(); return; }
    // 可随时改选健康库；取消上一项只读请求不触及选择/换票。
    cancelRow();
    const scoped = createStartupSession(freshSessionToken);
    if (!scoped) { expire(); return; }
    checking = slug;
    rowSession = scoped;
    const result = await scoped.request({ recheckSlug: slug });
    if (rowSession !== scoped || disposed) return;
    cancelRow();
    if (!current() || (result?.kind === "failed" && result.reason === "refresh-failed")) { expire(); return; }
    if (result?.kind !== "choices") return; // 暂态失败保留该行及明确的重查入口。
    const item = result.workspaces[0];
    rows = item ? rows.map(row => row.slug === slug ? item : row) : rows.filter(row => row.slug !== slug);
  }

  function canLoadCurrentChoices(): boolean {
    return !verifying && !handingOff && issue !== "sessionExpired";
  }

  async function choose(slug: string): Promise<void> {
    const row = rows.find(item => item.slug === slug);
    if (verifying || !row || row.availability === "inactive") return;
    if (row.availability === "unverifiable") { await recheckRow(slug); return; }
    cancelRow();
    if (!startup || !current()) { expire(); return; }
    rows = [];
    verifying = true;
    issue = null;
    const pending = startup.request({ workspaceSlug: slug });
    onselect?.();
    const response = await pending;
    if (disposed) return;
    if (!current() || (response?.kind === "failed" && response.reason === "refresh-failed")) { expire(); return; }
    if (response?.kind === "selected") {
      landing = workspacePath(slug);
      window.history.replaceState(null, "", landing);
      handoff(response, slug);
      return;
    }
    await recheckChoices(response?.kind === "failed" && response.reason === "membership-inactive" ? "membershipInactive"
      : response?.kind === "failed" && response.reason === "forbidden" ? "forbidden"
      : response?.kind === "failed" && response.reason === "result-unknown" ? "selectionUnknown" : "switchFailed");
  }

  function handledBySwitchAccountPage(): boolean {
    if (!("credentialless" in window) || !window.credentialless || !isFramed()) return false;
    try {
      const parent = new URL(window.parent.location.href);
      return parent.pathname === "/auth/login" && parent.searchParams.get("switchAccount") === "1";
    } catch {
      return false;
    }
  }

  async function completeLogin(): Promise<void> {
    const result = await (exchange ?? handleCallback(window.location.href));
    if (disposed) return;
    if (result.ok) {
      if (isFramed()) {
        postAuthEmbedMessage({
          source: "maplayer-auth",
          type: "success",
          returnTo: sanitizeReturnTo(result.returnTo),
        });
        embeddedDone = true;
        return;
      }
      await start(result.returnTo);
      return;
    }

    if (result.activationRetry !== undefined) {
      loginHref = "/auth/login#activated=" + encodeURIComponent(result.activationRetry);
    }
    temporarilyUnavailable = result.temporarilyUnavailable === true;
    if (isFramed()) {
      postAuthEmbedMessage({
        source: "maplayer-auth",
        type: "error",
        message: signInErrorText(result.error, language, copy, temporarilyUnavailable),
      });
    }
    error = result.error || "callback_failed";
  }

  onMount(() => {
    // 仅兼容更新前已打开的登录窗口；新登录统一使用顶层回调。
    if (started || handledBySwitchAccountPage()) return;
    started = true;
    void completeLogin().catch(() => {
      // A blocked browser store or unexpected SDK failure still leaves a fresh sign-in path.
      if (!disposed) error = "callback_failed";
    });
    window.addEventListener("storage", checkGeneration);
    window.addEventListener("popstate", checkGeneration);
    document.addEventListener("visibilitychange", checkGeneration);
    return () => {
      disposed = true;
      cancelRow("unmounted");
      startup?.cancel("unmounted");
      window.removeEventListener("storage", checkGeneration);
      window.removeEventListener("popstate", checkGeneration);
      document.removeEventListener("visibilitychange", checkGeneration);
    };
  });
</script>

<svelte:head><title>{copy.signingIn} - {copy.brand}</title></svelte:head>

<main class="auth-page" class:embedded={isFramed()} lang={localeTag(language)}>
  <section class="auth-panel" class:compact={isFramed()} aria-live="polite">
    {#if embeddedDone}
      <div class="brand"><Logo brand={copy.brand} descriptor={copy.brandDescriptor} /></div>
      <span class="check" aria-hidden="true">✓</span>
      <h1>{copy.loginSucceeded}</h1>
      <p class="message">{copy.callbackEntering}</p>
    {:else if error}
      {#if !isFramed()}<div class="brand"><Logo brand={copy.brand} descriptor={copy.brandDescriptor} /></div>{/if}
      <h1>{copy.callbackFailed}</h1>
      <p class="message">{signInErrorText(error, language, copy, temporarilyUnavailable)}</p>
      <a href={loginHref} referrerpolicy="no-referrer">{copy.backToLogin}</a>
      {#if hostedProviderLink("status")}<a href={hostedProviderLink("status")} target="_blank" rel="noopener noreferrer">{copy.loginServiceStatus}</a>{/if}
    {:else if picker}
      <div class="brand"><Logo brand={copy.brand} descriptor={copy.brandDescriptor} /></div>
      <h1>{workspaceCopy.chooseWorkspace}</h1>
      <div class="workspace-startup" aria-busy={verifying}>
        {#if issue}<p class="message" role="alert">{workspaceCopy.errors[issue]}</p>{/if}
        {#if verifying}
          <p class="message" role="status">{workspaceCopy.checkingWorkspaceChoices}</p>
        {:else if issue === "sessionExpired"}
          <a href="/auth/login" referrerpolicy="no-referrer">{copy.backToLogin}</a>
        {:else}
          {#if issue === "forbidden"}<WorkspaceAccessRecovery />{/if}
          {#if issue !== "forbidden" || rows.length > 0}
            <InviteVerificationHint {language} />
            <div class="startup-choices" use:pickerReady>
              <WorkspaceChoiceRows workspaces={rows} labels={workspaceCopy} {checking} onchoose={(slug) => void choose(slug)} />
            </div>
          {/if}
          {#if rows.length === 0 && issue !== "forbidden"}<button type="button" class="workspace-recheck"
            disabled={!canLoadCurrentChoices()} onclick={() => void recheckChoices()}>{issue === "membershipInactive" ? workspaceCopy.otherWorkspaces : workspaceCopy.retryWorkspaceChoices}</button>{/if}
        {/if}
      </div>
    {:else}
      <div class="brand"><Logo brand={copy.brand} descriptor={copy.brandDescriptor} /></div>
      <span class="spinner" aria-hidden="true"></span>
      <h1>{verifying ? workspaceCopy.checkingWorkspaceChoices : copy.callbackEntering}</h1>
    {/if}
  </section>
</main>

<style>
  .auth-page {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 2rem;
    background: #efebe2;
    color: #221e17;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
  }

  .auth-page.embedded {
    min-height: auto;
    padding: 2rem 1rem;
    background: transparent;
  }

  .auth-panel {
    width: min(100%, 24rem);
    border: 1px solid #e6dfd0;
    border-radius: 18px;
    background: #fbfaf5;
    padding: 2.5rem 2rem;
    text-align: center;
    box-shadow: 0 24px 60px -30px rgba(34, 30, 23, 0.28);
  }

  .auth-panel.compact {
    border: 0;
    background: transparent;
    box-shadow: none;
    padding: 0.5rem;
  }

  .brand {
    display: flex;
    justify-content: center;
    margin: 0 0 1.5rem;
  }

  .spinner {
    display: inline-block;
    width: 30px;
    height: 30px;
    margin-bottom: 1.25rem;
    border-radius: 50%;
    border: 3px solid rgba(245, 197, 66, 0.24);
    border-top-color: #f5c542;
    animation: auth-spin 0.8s linear infinite;
  }

  .check {
    display: inline-grid;
    place-items: center;
    width: 40px;
    height: 40px;
    margin-bottom: 1rem;
    border-radius: 50%;
    background: #161513;
    color: #f5c542;
    font-size: 1.25rem;
    font-weight: 700;
  }

  @keyframes auth-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }

  h1 {
    margin: 0;
    font-family: Georgia, "Songti SC", "SimSun", "Noto Serif CJK SC", serif;
    font-size: 1.35rem;
    font-weight: 600;
    line-height: 1.35;
  }

  .message {
    margin: 0.75rem 0 0;
    color: #5c5447;
    font-size: 0.875rem;
    line-height: 1.6;
  }

  .startup-choices {
    margin-top: 1rem;
    max-height: 16rem;
    overflow: auto;
    --text-2: #221e17;
    --text-3: #5c5447;
    --bg: #efebe2;
  }

  .workspace-recheck {
    margin-top: .75rem;
    padding: .45rem .7rem;
    color: #221e17;
    border: 1px solid #d1c7b5;
    border-radius: 7px;
    background: transparent;
    cursor: pointer;
  }

  a {
    display: inline-block;
    margin-top: 1.25rem;
    border-radius: 10px;
    background: #161513;
    color: #f6f1e7;
    font-weight: 600;
    padding: 0.7rem 1.4rem;
    text-decoration: none;
  }
</style>
