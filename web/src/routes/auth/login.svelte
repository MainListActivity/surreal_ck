<script lang="ts">
  import { hostedProviderLink } from "../../lib/provider-links";
  import { onMount } from "svelte";
  import Logo from "../../components/Logo.svelte";
  import WorkspaceLanguagePicker from "../../components/WorkspaceLanguagePicker.svelte";
  import { isSignInTemporarilyUnavailable, login, switchAccount } from "../../lib/auth";
  import { browserTabSession } from "../../lib/browser-tab-session";
  import { runLoginAttempt } from "../../lib/login-loop";
  import { sanitizeReturnTo } from "../../lib/auth-embed-protocol";
  import { localeTag } from "../../lib/i18n/locale";
  import { authShellCatalog, signInErrorText } from "../../lib/i18n/auth-shell";

  let { attempt }: { attempt?: Promise<boolean> } = $props();
  const query = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const otherTab = query.get("otherTab") === "1";
  const unsaved = otherTab && query.get("unsaved") === "1";
  let signedOut = $state(query.get("signedOut") === "1" || otherTab || browserTabSession?.requiresExplicitLogin() === true);
  const activation = typeof window !== "undefined" && window.location.hash.startsWith("#activated=")
    ? window.location.hash.slice("#activated=".length) : undefined;
  const switchEntry = query.get("switchAccount") === "1";
  let paused = $state(false);
  let inFlight = false;
  const privateLoginUrl = typeof window === "undefined" ? "/auth/login" : new URL("/auth/login", window.location.origin).href;

  let error = $state<string | null>(null);
  let temporarilyUnavailable = $state(false);
  let slow = $state(false);
  const copy = $derived($authShellCatalog.messages);
  const language = $derived($authShellCatalog.language);

  function callbackErrorMessage(value: unknown): string {
    return value instanceof Error ? value.message : String(value);
  }

  function returnToFromLocation(): string {
    const value = new URLSearchParams(window.location.search).get("returnTo");
    return sanitizeReturnTo(value);
  }

  async function startLogin(automatic = false): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    error = null;
    temporarilyUnavailable = false;
    slow = false;
    try {
      const allowed = await ((automatic && attempt) || runLoginAttempt(automatic, async () => {
        await login(returnToFromLocation(), {
          bypassLocalSession: paused,
          force: signedOut,
          explicitAfterRemoteEnd: !automatic || activation !== undefined,
          activation,
          // Normal first opening can skip the issuer compatibility redirect.
          // An explicit retry still follows the established entry.
          preferCkInteractiveEndpoint: automatic && !paused,
        });
      }));
      if (!allowed) paused = true;
    } catch (value) {
      if (callbackErrorMessage(value) === "explicit_signin_required") {
        // A different page just ended the browser's login. Ask for a fresh
        // explicit sign-in even when this page did not yet have a session.
        signedOut = true;
        paused = false;
      } else {
        error = callbackErrorMessage(value) || "login_failed";
        temporarilyUnavailable = isSignInTemporarilyUnavailable(value);
      }
    } finally {
      inFlight = false;
    }
  }

  async function manualSwitch(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    try { await switchAccount(); } finally { inFlight = false; }
  }

  onMount(() => {
    if (switchEntry && !signedOut) { void manualSwitch(); return; }
    if (signedOut && activation === undefined) return;
    const timer = window.setTimeout(() => {
      slow = true;
    }, 8000);
    void startLogin(true);
    return () => window.clearTimeout(timer);
  });
</script>

{#snippet privateWindowLogin()}
  <label class="private-login">
    {copy.privateWindowHint}
    <input type="url" value={privateLoginUrl} readonly onclick={(event) => event.currentTarget.select()} />
  </label>
{/snippet}

<svelte:head><title>{copy.login} - {copy.brand}</title></svelte:head>

<main class="auth-page" lang={localeTag(language)}>
  <div class="language"><WorkspaceLanguagePicker /></div>
    <section class="auth-panel" aria-live="polite">
      <div class="brand"><Logo brand={copy.brand} descriptor={copy.brandDescriptor} /></div>
      {#if paused}
        <h1>{copy.loginPaused}</h1>
        <p class="message">{copy.loginPausedExplanation}</p>
        <button type="button" onclick={() => void startLogin()}>{copy.retry}</button>
        <button type="button" onclick={manualSwitch}>{copy.loginPausedSwitch}</button>
      {:else if error}
        <h1>{copy.loginFailed}</h1>
        <p class="message">{signInErrorText(error, language, copy, temporarilyUnavailable)}</p>
        <button type="button" onclick={() => void startLogin()}>{copy.retry}</button>
        {#if hostedProviderLink("status")}{@const href = hostedProviderLink("status")}<p class="message"><a {href} target="_blank" rel="noopener noreferrer">{copy.loginServiceStatus}</a></p>{/if}
      {:else if signedOut}
        {#if otherTab}
          <h1>{copy.otherTabSignedOut}</h1>
          {#if unsaved}<p class="message" role="status">{copy.otherTabUnsaved}</p>{/if}
        {:else}
          <h1>{copy.signedOut}</h1>
        {/if}
        <button type="button" onclick={() => void startLogin()}>{copy.signInAgain}</button>
        {#if !otherTab}
          <button type="button" onclick={() => void startLogin()}>{copy.otherAccount}</button>
          <details><summary>{copy.privateWindow}</summary>{@render privateWindowLogin()}</details>
        {/if}
      {:else}
        <span class="spinner" aria-hidden="true"></span>
        <h1>{copy.redirecting}</h1>
        {#if slow}
          <p class="message">{copy.redirectSlow}</p>
          <!-- A pending SDK operation holds inFlight. Reload only this GET document;
               the per-tab redirect breaker survives, and the callback is never replayed. -->
          <button type="button" onclick={() => window.location.reload()}>{copy.retry}</button>
          {#if hostedProviderLink("status")}{@const href = hostedProviderLink("status")}<p class="message"><a {href} target="_blank" rel="noopener noreferrer">{copy.loginServiceStatus}</a></p>{/if}
        {/if}
      {/if}
    </section>
</main>

<style>
  .language {
    position: absolute;
    inset: 16px 16px auto auto;
  }

  .auth-page {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 2rem;
    background: #efebe2;
    color: #221e17;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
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

  details,
  .private-login {
    margin-top: .75rem;
    color: #5c5447;
    font-size: .875rem;
  }

  summary {
    cursor: pointer;
  }

  .private-login {
    display: grid;
    gap: .5rem;
  }

  .private-login input {
    width: 100%;
    padding: .5rem;
    border: 1px solid #e6dfd0;
    border-radius: 8px;
    background: #fbfaf5;
    color: #221e17;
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

  button {
    margin-top: 1.25rem;
    border: 0;
    border-radius: 10px;
    background: #161513;
    color: #f6f1e7;
    cursor: pointer;
    font: inherit;
    font-weight: 600;
    padding: 0.7rem 1.4rem;
  }
</style>
