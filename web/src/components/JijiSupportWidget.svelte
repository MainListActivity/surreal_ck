<script lang="ts">
  import JijiAssistant, { type JijiState } from "./JijiAssistant.svelte";
  import { createProductFeedbackSender, formatFeedbackReceiptReply } from "../lib/product-feedback";

  type Message = { id: string; role: "user" | "assistant"; text: string };
  const sender = createProductFeedbackSender();
  let open = $state(false);
  let text = $state("");
  let contact = $state("");
  let sending = $state(false);
  let error = $state<string | null>(null);
  let widgetJijiState = $state<JijiState>("idle");
  let messages = $state<Message[]>([{ id: "welcome", role: "assistant", text: "你好！我是吉吉客服。使用中遇到任何不便或有改进建议，直接发消息给我即可，研发团队会定期查看整理。" }]);

  async function send(): Promise<void> {
    if (sending) return;
    const content = text.trim();
    sending = true;
    error = null;
    widgetJijiState = "thinking";
    try {
      const receipt = await sender.submit({ text: content, contact });
      messages = [...messages,
        { id: crypto.randomUUID(), role: "user", text: content },
        { id: crypto.randomUUID(), role: "assistant", text: formatFeedbackReceiptReply(receipt.id) }];
      text = "";
      widgetJijiState = "done";
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "发送失败，请稍后重试";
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

{#if open}
  <div class="support-dialog" role="dialog" aria-label="吉吉客服" tabindex="-1">
    <header>
      <JijiAssistant state={widgetJijiState} size={36} />
      <strong>吉吉客服 · 意见反馈</strong>
      <button type="button" class="close" aria-label="关闭吉吉客服" onclick={() => (open = false)}>×</button>
    </header>
    <div class="messages" aria-live="polite">
      {#each messages as message (message.id)}
        <p class:user={message.role === "user"}>{message.text}</p>
      {/each}
    </div>
    <form onsubmit={(event) => { event.preventDefault(); void send(); }}>
      <input aria-label="联系方式（可选）" bind:value={contact} disabled={sending} maxlength="200" placeholder="联系方式（微信/手机/邮箱，可选）" />
      <textarea aria-label="产品意见或问题反馈" bind:value={text} disabled={sending} maxlength="6000" placeholder="输入产品建议或问题反馈" onkeydown={handleKeydown}></textarea>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="footer">
        <small>仅提交你发送的消息与脱敏页面路径，不读取页面填报数据</small>
        <button type="submit" disabled={sending}>{sending ? "发送中" : "发送"}</button>
      </div>
    </form>
  </div>
{:else}
  <button type="button" class="launcher" onclick={() => (open = true)}>
    <JijiAssistant state={widgetJijiState} size={32} /><span>吉吉客服</span>
  </button>
{/if}

<style>
  .launcher { position: fixed; right: 22px; bottom: 22px; z-index: 25; display: inline-flex; height: 48px; align-items: center; justify-content: center; gap: 7px; padding: 0 16px 0 8px; border: 1px solid color-mix(in srgb, var(--gold) 22%, transparent); border-radius: var(--radius-pill); background: var(--ink); color: var(--ink-foreground); box-shadow: 0 12px 28px rgba(22, 21, 19, .24); cursor: pointer; font-size: 13px; font-weight: 650; }
  .launcher:hover { background: var(--ink-2); }
  .support-dialog { position: fixed; right: 22px; bottom: 22px; z-index: 30; display: flex; flex-direction: column; width: min(370px, calc(100vw - 32px)); height: min(540px, calc(100dvh - 32px)); overflow: hidden; border: 1px solid var(--border); border-radius: 18px; background: var(--surface, #fff); color: var(--text-1, #161513); box-shadow: 0 12px 36px rgba(22, 21, 19, .24); font-family: var(--font-sans); }
  header { display: flex; align-items: center; gap: 8px; padding: 12px; border-bottom: 1px solid var(--border); }
  header strong { flex: 1; font-size: 15px; }
  .close { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 24px; }
  .messages { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; }
  .messages p { width: fit-content; max-width: 90%; margin: 0 0 10px; padding: 10px 12px; border-radius: 12px; background: var(--surface-2, #f5f3ef); font-size: 14px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
  .messages p.user { margin-left: auto; background: var(--seed-soft, #fff1c4); }
  form { display: grid; gap: 8px; padding: 12px; border-top: 1px solid var(--border); }
  input, textarea { box-sizing: border-box; width: 100%; padding: 8px 10px; border: 1px solid var(--border, #ddd); border-radius: 8px; background: var(--surface, #fff); color: inherit; font: inherit; font-size: 13px; }
  textarea { min-height: 70px; resize: vertical; }
  .footer { display: flex; align-items: center; gap: 8px; }
  small { flex: 1; color: var(--text-3, #777); font-size: 11px; line-height: 1.4; }
  .footer button { padding: 8px 14px; border: 0; border-radius: 8px; background: var(--ink, #161513); color: var(--ink-foreground, #fff); cursor: pointer; }
  .footer button:disabled { opacity: .5; cursor: wait; }
  .error { margin: 0; color: var(--danger, #b42318); font-size: 13px; }
  @media (max-width: 480px) { .support-dialog { right: 16px; bottom: 16px; } }
</style>
