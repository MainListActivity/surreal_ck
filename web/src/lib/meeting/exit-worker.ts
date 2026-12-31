import { releaseSeat, type ExitRequest } from "./exit-request";

// 仅处理一次性消息，无 fetch 拦截，无持久化。刷新后的同一标签页可以撤回自己的离会。
type ExitMessage = { key: string; request?: ExitRequest };
type ExitEvent = MessageEvent<ExitMessage> & { waitUntil(work: Promise<void>): void };
const cancelled = new Set<string>();
const worker = self as unknown as { addEventListener(type: "message", handle: (event: ExitEvent) => void): void };
worker.addEventListener("message", event => {
  const { key, request } = event.data;
  if (!request) {
    cancelled.add(key);
    setTimeout(() => cancelled.delete(key), 5000);
    return;
  }
  event.waitUntil((async () => {
    await new Promise(resolve => setTimeout(resolve, 2200));
    if (cancelled.delete(key)) return;
    // 同一席位重复离会不会删除后来加入的新席位。
    await releaseSeat(request).catch(() => releaseSeat(request));
  })());
});
