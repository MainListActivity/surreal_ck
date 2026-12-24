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
  refreshPage: "Refresh page",
  refreshAdvice: "After changing networks, use Refresh page to reload security verification.",
  refreshOpenNotice: "You will need to enter your name and unique ID again after refreshing.",
  refreshDraftNotice: "We check that this tab’s draft is saved before refreshing. If identity verification is required again, re-enter your name and ID. Re-enter unsubmitted objections and payment account details, and select any files not yet uploaded again.",
  refreshDraftFailed: "The draft could not be confirmed as saved, possibly because browser storage is unavailable. Refreshing may lose unsaved content. Refresh anyway? Cancel to keep this page.",
  refreshBusy: "Wait for any current saving or uploading to finish before refreshing.",
  help: "If this keeps happening, try another permitted network or browser, or contact the administrator who sent the link.",
} satisfies PublicTurnstileMessages;
