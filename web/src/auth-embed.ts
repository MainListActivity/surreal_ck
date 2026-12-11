import { isAuthenticated, login } from "./lib/auth";
import { runLoginAttempt } from "./lib/login-loop";
import { shellCatalog } from "./lib/i18n/shell";
import {
  isFramed,
  postAuthEmbedMessage,
  sanitizeReturnTo,
} from "./lib/auth-embed-protocol";

const returnTo = sanitizeReturnTo(
  new URLSearchParams(window.location.search).get("returnTo"),
);

const status = document.querySelector('[role="status"]');
shellCatalog.subscribe(({ messages }) => {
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
    postAuthEmbedMessage({
      source: "maplayer-auth",
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

void main();
