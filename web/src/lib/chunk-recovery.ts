/**
 * 发布窗口内若浏览器取到了尚未上线的分包，Cloudflare Pages 的 SPA 回退会以 200 返回 index.html，
 * 并被区域级浏览器缓存保留数小时，之后每次打开都是白屏。入口分包加载失败时，
 * 先用 cache: "reload" 重新拉取本页已请求过的静态资源以覆盖坏缓存，再整页重载一次；
 * 一分钟内重复失败则不再重载，改为提示用户。
 */
const STORAGE_KEY = "ck.chunk-recovery-at";
const RETRY_WINDOW_MS = 60_000;

export type ChunkRecoveryEnv = {
  origin: string;
  storage: Pick<Storage, "getItem" | "setItem">;
  resources: () => string[];
  refetch: (url: string) => Promise<unknown>;
  reload: () => void;
  now: () => number;
  canAutoReload?: () => boolean;
};

export function staleAssetUrls(origin: string, resources: readonly string[], error: unknown): string[] {
  const urls = new Set<string>();
  const message = error instanceof Error ? error.message : String(error);
  for (const candidate of [...resources, ...(message.match(/https?:\/\/\S+?\.(?:js|css)\b/gu) ?? [])]) {
    try {
      const url = new URL(candidate, origin);
      if (url.origin === origin && url.pathname.startsWith("/assets/")) urls.add(url.origin + url.pathname);
    } catch { /* 忽略无法解析的地址 */ }
  }
  return [...urls];
}

/** 返回 true 表示已安排重载；false 表示近期已尝试过，应提示用户。 */
export async function recoverFromStaleChunks(error: unknown, env: ChunkRecoveryEnv): Promise<boolean> {
  if (env.canAutoReload && !env.canAutoReload()) return false;
  const last = Number(env.storage.getItem(STORAGE_KEY) ?? 0);
  if (Number.isFinite(last) && env.now() - last < RETRY_WINDOW_MS) return false;
  env.storage.setItem(STORAGE_KEY, String(env.now()));
  await Promise.allSettled(staleAssetUrls(env.origin, env.resources(), error).map((url) => env.refetch(url)));
  env.reload();
  return true;
}

export function browserChunkRecoveryEnv(): ChunkRecoveryEnv {
  return {
    origin: window.location.origin,
    storage: window.sessionStorage,
    resources: () => performance.getEntriesByType("resource").map((entry) => entry.name),
    refetch: (url) => fetch(url, { cache: "reload", credentials: "same-origin" }),
    reload: () => window.location.reload(),
    now: Date.now,
    canAutoReload: () => !!document.getElementById("boot")
      && !document.querySelector('[data-refresh-busy="true"], [data-unsaved="true"]'),
  };
}

/** Only the pre-mount fallback needs to warm/reload chunks if the inline guard was unavailable. */
export function recoverBrowserChunks(error: unknown): Promise<boolean> {
  return recoverFromStaleChunks(error, browserChunkRecoveryEnv());
}
