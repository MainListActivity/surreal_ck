import type { PublicTurnstileMessages } from "./public-turnstile.zh";

export const publicTurnstileEn = {
  retry: "Retry",
  unconfigured: "Security verification is temporarily unavailable.",
  loading: "Loading security verification…",
  ready: "Complete the security verification. If the widget is not displayed, try again.",
  loadTimeout: "Security verification took too long to load. Try again.",
  loadFailed: "Security verification could not load. Your network may be restricted or the resource blocked. Try again.",
  renderFailed: "The security verification widget cannot be displayed. Try again.",
  configurationError: "Security verification is not configured correctly. Contact the administrator who sent the link.",
  expired: "Security verification expired. Try again.",
  verificationFailed: "Security verification failed. Try again.",
  help: "If this keeps happening, try another permitted network or browser, or contact the administrator who sent the link.",
} satisfies PublicTurnstileMessages;
