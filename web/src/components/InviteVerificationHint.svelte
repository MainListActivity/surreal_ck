<script lang="ts">
  import { getToken, parseUserFromToken } from "../lib/auth";
  import type { Locale } from "../lib/i18n/locale";
  import { startupPickerCopy } from "../lib/i18n/startup-picker";

  let { language }: { language: Locale } = $props();
  // Informational only. Never consult a pending invite/name/count, never use
  // this client-side hint to authorize access, and never block a bound workspace.
  const account = parseUserFromToken(getToken());
</script>

{#if account?.subject && account.emailVerified !== true}
  <p class="invite-email-hint">{startupPickerCopy[language].verifyEmailForInvites}</p>
{/if}

<style>
  .invite-email-hint { font-size: .85rem; line-height: 1.5; color: var(--text-2, #667085); }
</style>
