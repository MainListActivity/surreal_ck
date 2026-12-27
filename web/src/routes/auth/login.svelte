<script lang="ts">
  import { hostedProviderLink } from "../../lib/provider-links";
  import { onMount } from "svelte";
  import Logo from "../../components/Logo.svelte";
  import WorkspaceLanguagePicker from "../../components/WorkspaceLanguagePicker.svelte";
  import { createAccountSwitchUrl, handleCallback, isSignInTemporarilyUnavailable, login, prepareAccountSwitch } from "../../lib/auth";
  import { runLoginAttempt } from "../../lib/login-loop";
  import { sanitizeReturnTo } from "../../lib/auth-embed-protocol";
  import { localeTag } from "../../lib/i18n/locale";
  import { shellCatalog, signInErrorText } from "../../lib/i18n/shell";

  let { attempt }: { attempt?: Promise<boolean> } = $props();
  const query = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const otherTab = query.get("otherTab") === "1";
  const unsaved = otherTab && query.get("unsaved") === "1";
  const signedOut = query.get("signedOut") === "1" || otherTab;
  const activation = typeof window !== "undefined" && window.location.hash.startsWith("#activated=")
    ? window.location.hash.slice("#activated=".length) : undefined;
  let switchingAccount = $state(query.get("switchAccount") === "1");
  let paused = $state(false);
  let inFlight = false;
  const supportsIsolatedLogin = typeof HTMLIFrameElement !== "undefined"
    && "credentialless" in HTMLIFrameElement.prototype;
  const privateLoginUrl = typeof window === "undefined" ? "/auth/login" : new URL("/auth/login", window.location.origin).href;

  let error = $state<string | null>(null);
  let temporarilyUnavailable = $state(false);
  let slow = $state(false);
  let switchUrl = $state<string | null>(null);
  const copy = $derived($shellCatalog.messages);
  const language = $derived($shellCatalog.language);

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
        if (switchingAccount) {
          switchUrl = await createAccountSwitchUrl();
        } else {
          await login(returnToFromLocation(), {
            bypassLocalSession: paused,
            force: signedOut,
            explicitAfterRemoteEnd: otherTab && !automatic,
            activation,
            // Normal first opening can skip the issuer compatibility redirect.
            // An explicit retry still follows the established entry.
            preferCkInteractiveEndpoint: automatic && !paused,
          });
        }
      }));
      if (!allowed) paused = true;
    } catch (value) {
      error = callbackErrorMessage(value) || "login_failed";
      temporarilyUnavailable = isSignInTemporarilyUnavailable(value);
    } finally {
      inFlight = false;
    }
  }

  async function manualSwitch(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    try { await prepareAccountSwitch(); } finally { inFlight = false; }
    // The callback checks this fixed same-origin parent path. Do not copy returnTo.
    window.history.replaceState(null, "", "/auth/login?switchAccount=1");
    switchingAccount = true;
    paused = false;
    if (supportsIsolatedLogin) void startLogin();
  }

  function mountIsolatedLogin(frame: HTMLIFrameElement, url: string) {
    frame.setAttribute("credentialless", "");
    const loginLocation = new URL(url);
    // ma_hono 的平台租户由协议域跳到登录域，通行密钥授权跟随登录域。
    if (loginLocation.hostname.startsWith("o.") && loginLocation.pathname.startsWith("/t/")) {
      loginLocation.hostname = `auth.${loginLocation.hostname.slice(2)}`;
    }
    frame.allow = `publickey-credentials-get ${loginLocation.origin}; publickey-credentials-create ${loginLocation.origin}`;
    frame.src = url;
  }

  async function finishAccountSwitch(event: Event) {
    const frame = event.currentTarget as HTMLIFrameElement;
    let callback: URL;
    try {
      const url = frame.contentWindow?.location.href;
      if (!url) return;
      callback = new URL(url);
    } catch {
      // 授权和登录页面在 IdP 域上，回到本站后才能读取 URL。
      return;
    }
    if (callback.origin !== window.location.origin || callback.pathname !== "/auth/callback") return;

    switchUrl = null;
    try {
      const result = await handleCallback(callback.href);
      if (result.ok) window.location.replace(result.returnTo);
      else {
        error = result.error || "callback_failed";
        temporarilyUnavailable = result.temporarilyUnavailable === true;
      }
    } catch {
      error = "callback_failed";
      temporarilyUnavailable = false;
    }
  }

  onMount(() => {
    if (signedOut || (switchingAccount && !supportsIsolatedLogin)) return;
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
  {#if switchUrl}
    <section class="switch-panel">
      <h1>{copy.accountSwitch}</h1>
      <iframe title={copy.accountSwitchFrame} use:mountIsolatedLogin={switchUrl} onload={finishAccountSwitch}></iframe>
      <details>
        <summary>{copy.privateWindow}</summary>
        {@render privateWindowLogin()}
      </details>
    </section>
  {:else}
    <section class="auth-panel" aria-live="polite">
      <div class="brand"><Logo brand={copy.brand} descriptor={copy.brandDescriptor} /></div>
      {#if paused}
        <h1>{copy.loginPaused}</h1>
        <p class="message">{copy.loginPausedExplanation}</p>
        <button type="button" onclick={() => { switchingAccount = false; void startLogin(); }}>{copy.retry}</button>
        <button type="button" onclick={manualSwitch}>{copy.loginPausedSwitch}</button>
      {:else if error}
        <h1>{copy.loginFailed}</h1>
        <p class="message">{signInErrorText(error, language, copy, temporarilyUnavailable)}</p>
        <button type="button" onclick={() => void startLogin()}>{copy.retry}</button>
        {#if hostedProviderLink("status")}{@const href = hostedProviderLink("status")}<p class="message"><a {href} target="_blank" rel="noopener noreferrer">{copy.loginServiceStatus}</a></p>{/if}
        {#if switchingAccount}{@render privateWindowLogin()}{/if}
      {:else if signedOut}
        {#if otherTab}
          <h1>{copy.otherTabSignedOut}</h1>
          {#if unsaved}<p class="message" role="status">{copy.otherTabUnsaved}</p>{/if}
        {:else}
          <h1>{copy.signedOut}</h1>
        {/if}
        <button type="button" onclick={() => void startLogin()}>{copy.signInAgain}</button>
        {#if !otherTab}<p class="message"><a href="/auth/login?switchAccount=1">{copy.otherAccount}</a></p>{/if}
      {:else if switchingAccount && !supportsIsolatedLogin}
        <h1>{copy.accountSwitch}</h1>
        {@render privateWindowLogin()}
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
  {/if}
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

  .switch-panel {
    width: min(100%, 36rem);
    text-align: center;
  }

  iframe {
    width: 100%;
    height: min(42rem, 80vh);
    margin-top: 1rem;
    border: 0;
    border-radius: 18px;
    background: #fbfaf5;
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
