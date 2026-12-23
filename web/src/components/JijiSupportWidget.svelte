<script lang="ts">
  import { hostedProviderEnabled } from "../lib/provider-links";
  import JijiAssistant, { type JijiState } from "./JijiAssistant.svelte";
  import { createProductFeedbackSender } from "../lib/product-feedback";
  import { trackKeyboardViewport } from "../lib/keyboard-viewport";

  import type { Readable } from "svelte/store";
  import type { Locale } from "../lib/i18n/locale";
  import type { ShellMessages } from "../lib/i18n/shell.zh";
  import { shellCatalog } from "../lib/i18n/shell";

  type SupportCatalog = Readable<{ language: Locale; messages: Pick<ShellMessages, "support"> }>;
  let { catalog = shellCatalog, open = $bindable(false), mobileFooter = false }: {
    catalog?: SupportCatalog; open?: boolean; mobileFooter?: boolean;
  } = $props();
  type Message = { id: string; role: "user" | "assistant"; text: string };
  const copy = $derived($catalog.messages.support);
  const feedbackEnabled = hostedProviderEnabled();
  const sender = createProductFeedbackSender();
  let text = $state("");
  let contact = $state("");
  let sending = $state(false);
  let error = $state<string | null>(null);
  let widgetJijiState = $state<JijiState>("idle");
  let messages = $state<Message[]>([]);

  async function send(): Promise<void> {
    if (!feedbackEnabled || sending) return;
    const content = text.trim();
    sending = true;
    error = null;
    widgetJijiState = "thinking";
    try {
      const receipt = await sender.submit({ text: content, contact });
      messages = [...messages,
        { id: crypto.randomUUID(), role: "user", text: content },
        { id: crypto.randomUUID(), role: "assistant", text: receipt.id }];
      text = "";
      widgetJijiState = "done";
    } catch (cause) {
      error = cause instanceof Error ? cause.message : copy.error;
      widgetJijiState = "error";
    } finally {
      sending = false;
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void send();
    }
  }
</script>

{#if feedbackEnabled && open}
  <div class="support-dialog" use:trackKeyboardViewport role="dialog" aria-label={copy.name} tabindex="-1">
    <header>
      <div aria-hidden="true"><JijiAssistant state={widgetJijiState} size={36} /></div>
      <strong>{copy.title}</strong>
      <button type="button" class="close" aria-label={copy.close} onclick={() => (open = false)}>×</button>
    </header>
    <div class="support-body">
      <div class="messages" aria-live="polite">
        <p>{copy.welcome}</p>
        {#each messages as message (message.id)}
          <p class:user={message.role === "user"}>{message.role === "assistant" ? copy.receipt(message.text) : message.text}</p>
        {/each}
      </div>
      <form onsubmit={(event) => { event.preventDefault(); void send(); }}>
        <input aria-label={copy.contact} bind:value={contact} disabled={sending} maxlength="200" placeholder={copy.contactPlaceholder} />
        <textarea aria-label={copy.feedback} bind:value={text} disabled={sending} maxlength="6000" placeholder={copy.feedbackPlaceholder} onkeydown={handleKeydown}></textarea>
        {#if error}<p class="error" role="alert">{$catalog.language === "en" ? copy.error : error}</p>{/if}
        <div class="footer">
          <small>{copy.privacy}</small>
          <button type="submit" disabled={sending}>{sending ? copy.sending : copy.send}</button>
        </div>
      </form>
    </div>
  </div>
{:else if feedbackEnabled}
  <button type="button" class="launcher" class:mobile-footer={mobileFooter} aria-label={copy.name} onclick={() => (open = true)}>
    <JijiAssistant state={widgetJijiState} size={32} /><span>{copy.name}</span>
  </button>
{/if}

<style>
  .launcher { position: fixed; right: 22px; bottom: 22px; z-index: 25; display: inline-flex; height: 48px; align-items: center; justify-content: center; gap: 7px; padding: 0 16px 0 8px; border: 1px solid color-mix(in srgb, var(--gold) 22%, transparent); border-radius: var(--radius-pill); background: var(--ink); color: var(--ink-foreground); box-shadow: 0 12px 28px rgba(22, 21, 19, .24); cursor: pointer; font-size: 13px; font-weight: 650; }
  .launcher:hover { background: var(--ink-2); }
  .support-dialog { position: fixed; right: 22px; bottom: calc(22px + var(--keyboard-viewport-bottom-inset, 0px)); z-index: 30; display: flex; flex-direction: column; width: min(370px, calc(100vw - 32px)); height: min(540px, calc(var(--keyboard-viewport-height, 100dvh) - 32px)); overflow: hidden; border: 1px solid var(--border); border-radius: 18px; background: var(--surface, #fff); color: var(--text-1, #161513); box-shadow: 0 12px 36px rgba(22, 21, 19, .24); font-family: var(--font-sans); }
  header { flex: none; display: flex; align-items: center; gap: 8px; padding: 12px; border-bottom: 1px solid var(--border); }
  header strong { flex: 1; font-size: 15px; }
  .close { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 24px; }
  .support-body { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; }
  .messages { flex: 1; min-height: 0; overflow-y: auto; padding: 0 16px; }
  .messages p:first-child { margin-top: 16px; }
  .messages p { width: fit-content; max-width: 90%; margin: 0 0 10px; padding: 10px 12px; border-radius: 12px; background: var(--surface-2, #f5f3ef); font-size: 14px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
  .messages p.user { margin-left: auto; background: var(--seed-soft, #fff1c4); }
  form { flex: none; display: grid; gap: 8px; padding: 12px; border-top: 1px solid var(--border); }
  input, textarea { box-sizing: border-box; width: 100%; padding: 8px 10px; border: 1px solid var(--border, #ddd); border-radius: 8px; background: var(--surface, #fff); color: inherit; font: inherit; font-size: 13px; }
  textarea { min-height: 70px; resize: vertical; }
  .footer { display: flex; align-items: center; gap: 8px; }
  small { flex: 1; color: var(--text-3, #777); font-size: 11px; line-height: 1.4; }
  .footer button { padding: 8px 14px; border: 0; border-radius: 8px; background: var(--ink, #161513); color: var(--ink-foreground, #fff); cursor: pointer; }
  .footer button:disabled { opacity: .5; cursor: wait; }
  .error { margin: 0; color: var(--danger, #b42318); font-size: 13px; }
  @media (pointer: coarse) { input, textarea { font-size: 16px; } }
  @media (max-width: 640px) {
    .launcher.mobile-footer {
      position: static;
      display: flex;
      margin: 0 auto;
      margin-bottom: max(24px, env(safe-area-inset-bottom));
    }
  }
  @media (max-width: 480px) { .support-dialog { right: 16px; bottom: calc(16px + var(--keyboard-viewport-bottom-inset, 0px)); } }
</style>
