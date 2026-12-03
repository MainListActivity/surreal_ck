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
    error.textContent = "请输入 1 至 6000 字的意见，联系方式请勿超过 200 字。";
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
  send.textContent = "发送中";
  error.textContent = "";
  try {
    const response = await fetch("https://company.maplayer.top/api/feedback/surreal_ck", {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey, text, page, version: "", contact: contactValue }),
      signal: AbortSignal.timeout(15000),
    }).catch(() => { throw new Error("网络连接失败，请稍后重试"); });
    const body: unknown = await response.json().catch(() => null);
    const result = body && typeof body === "object" ? body as { ok?: unknown; result?: { id?: unknown }; error?: { message?: unknown } } : null;
    if (response.status === 429) throw new Error("提交太频繁了，请稍后再试");
    if (response.status !== 202 || result?.ok !== true || typeof result.result?.id !== "string" || !result.result.id) {
      throw new Error(typeof result?.error?.message === "string" ? result.error.message : "提交失败，请稍后重试");
    }
    appendMessage(text, "user");
    appendMessage(`收到你的意见啦！我已转交产品研发团队定期整理，感谢你的反馈。回执短号：#${result.result.id.slice(0, 8)}`, "assistant");
    input.value = "";
    previous = undefined;
  } catch (cause) {
    error.textContent = cause instanceof Error && cause.message ? cause.message : "提交失败，请稍后重试";
  } finally {
    sending = false;
    send.disabled = false;
    input.disabled = false;
    contact.disabled = false;
    send.textContent = "发送意见";
  }
});
