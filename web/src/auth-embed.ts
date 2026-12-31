import { getWebRuntimeConfig, showWebConfigurationError } from "./runtime-config";
import { isAuthenticated, isSignInTemporarilyUnavailable, login } from "./lib/auth";
import { runLoginAttempt } from "./lib/login-loop";
import { get } from "svelte/store";
import { authShellCatalog, signInErrorText } from "./lib/i18n/auth-shell";
import {
  isFramed,
  postAuthEmbedMessage,
  sanitizeReturnTo,
} from "./lib/auth-embed-protocol";

const returnTo = sanitizeReturnTo(
  new URLSearchParams(window.location.search).get("returnTo"),
);

const status = document.querySelector('[role="status"]');
authShellCatalog.subscribe(({ messages }) => {
  document.title = messages.embedTitle;
  status?.setAttribute("aria-label", messages.embedRedirect);
});

async function main(): Promise<void> {
  if (!isFramed()) {
    window.location.replace(
      `/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
    );
    return;
  }

  if (isAuthenticated()) {
    postAuthEmbedMessage({ source: "maplayer-auth", type: "success", returnTo });
    return;
  }

  try {
    if (!(await runLoginAttempt(true, () => login(returnTo)))) {
      window.location.replace("/auth/login?returnTo=" + encodeURIComponent(returnTo));
    }
  } catch (error) {
    const { language, messages } = get(authShellCatalog);
    postAuthEmbedMessage({
      source: "maplayer-auth",
      type: "error",
      message: signInErrorText("", language, messages, isSignInTemporarilyUnavailable(error)),
    });
  }
}

if (getWebRuntimeConfig()) void main();
else showWebConfigurationError(document.body);
