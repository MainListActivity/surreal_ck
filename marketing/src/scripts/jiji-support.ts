import { safeFeedbackPage } from "./feedback-page";

const root = document.querySelector<HTMLElement>("[data-jiji-support]");
const dialog = root?.querySelector<HTMLElement>(".dialog");
const launcher = root?.querySelector<HTMLButtonElement>(".launcher");
const close = root?.querySelector<HTMLButtonElement>(".close");
const form = root?.querySelector<HTMLFormElement>("form");
const input = root?.querySelector<HTMLTextAreaElement>("textarea");
const contact = root?.querySelector<HTMLInputElement>("input[name=contact]");
const messages = root?.querySelector<HTMLElement>(".messages");
const error = root?.querySelector<HTMLElement>(".error");
const send = root?.querySelector<HTMLButtonElement>(".send");
// 提示语随页面语言由组件通过 data-msg-* 传入。
const message = (key: "invalid" | "network" | "tooFrequent" | "failed" | "receipt" | "send" | "sending"): string => {
  const attribute = `msg${key.charAt(0).toUpperCase()}${key.slice(1)}`;
  return root?.dataset[attribute] ?? "";
};


let previous: { draft: string; key: string } | undefined;
let sending = false;

function appendMessage(text: string, role: "user" | "assistant"): void {
  if (!messages) return;
  const bubble = document.createElement("p");
  bubble.className = `bubble ${role}`;
  bubble.textContent = text;
  messages.append(bubble);
  messages.scrollTop = messages.scrollHeight;
}

launcher?.addEventListener("click", () => {
  if (!dialog) return;
  dialog.hidden = false;
  launcher.setAttribute("aria-expanded", "true");
  input?.focus();
});
for (const trigger of document.querySelectorAll("[data-open-jiji-support]")) {
  trigger.addEventListener("click", () => launcher?.click());
}
close?.addEventListener("click", () => {
  if (!dialog) return;
  dialog.hidden = true;
  launcher?.setAttribute("aria-expanded", "false");
  launcher?.focus();
});
input?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form?.requestSubmit();
  }
});
form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sending || !input || !contact || !error || !send) return;
  const text = input.value.trim();
  const contactValue = contact.value.trim();
  if (!text || text.length > 6000 || contactValue.length > 200) {
    error.textContent = message("invalid");
    return;
  }
  const page = safeFeedbackPage(window.location.origin, window.location.pathname);
  const draft = JSON.stringify({ text, contact: contactValue, page });
  const requestKey = previous?.draft === draft ? previous.key : crypto.randomUUID();
  previous = { draft, key: requestKey };
  sending = true;
  send.disabled = true;
  input.disabled = true;
  contact.disabled = true;
  send.textContent = message("sending");
  error.textContent = "";
  try {
    const response = await fetch("https://company.maplayer.top/api/feedback/surreal_ck", {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey, text, page, version: "", contact: contactValue }),
      signal: AbortSignal.timeout(15000),
    }).catch(() => { throw new Error(message("network")); });
    const body: unknown = await response.json().catch(() => null);
    const result = body && typeof body === "object" ? body as { ok?: unknown; result?: { id?: unknown }; error?: { message?: unknown } } : null;
    if (response.status === 429) throw new Error(message("tooFrequent"));
    if (response.status !== 202 || result?.ok !== true || typeof result.result?.id !== "string" || !result.result.id) {
      throw new Error(typeof result?.error?.message === "string" ? result.error.message : message("failed"));
    }
    appendMessage(text, "user");
    appendMessage(message("receipt").replace("{id}", result.result.id.slice(0, 8)), "assistant");
    input.value = "";
    previous = undefined;
  } catch (cause) {
    error.textContent = cause instanceof Error && cause.message ? cause.message : message("failed");
  } finally {
    sending = false;
    send.disabled = false;
    input.disabled = false;
    contact.disabled = false;
    send.textContent = message("send");
  }
});
