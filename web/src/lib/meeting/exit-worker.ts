import { releaseSeat, type ExitRequest } from "./exit-request";

// 仅处理一次性消息，无 fetch 拦截，无持久化。刷新后的同一标签页可以撤回自己的离会。
type ExitMessage = { key: string; request?: ExitRequest; page?: string };
type ExitEvent = MessageEvent<ExitMessage> & { waitUntil(work: Promise<void>): void };
const pending = new Map<string, () => void>();
const early = new Set<string>();
const worker = self as unknown as { addEventListener(type: "message", handle: (event: ExitEvent) => void): void };
worker.addEventListener("message", event => {
  const { key, request, page } = event.data;
  if (!request) {
    const cancel = pending.get(key);
    if (cancel) cancel();
    else {
      early.add(key);
      setTimeout(() => early.delete(key), 5000);
    }
    return;
  }
  if (!page) return;
  // 只负责刷新撤回，不在后台发起离会。页面凭证不落盘。
  event.waitUntil((async () => {
    const resume = early.delete(key) || await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), 5000);
      pending.set(key, () => { clearTimeout(timer); resolve(true); });
    });
    pending.delete(key);
    if (resume) await releaseSeat(request, page, "cancel").catch(() => releaseSeat(request, page, "cancel"));
  })());
});
