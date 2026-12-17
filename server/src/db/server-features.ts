import { env } from "../env";

/**
 * 数据库节点的功能声明（fork `/_internal/features`，随撤权候选版引入）。
 *
 * 用于按能力降级：撤权函数 auth::revoke_* 只在新版 fork 存在，蓝绿并行期两个
 * 节点能力不同，以执行该事务的节点为准；e9593fb/d60 没有该端点，探测失败或
 * 404 一律按「不支持」走旧流程，绝不因探测阻塞管理操作。
 *
 * 缓存随连接生命周期失效：root 连接每次（重）建都会调 resetServerFeaturesCache，
 * 下次读取重新探测，因此切换数据库节点或重连后不会沿用旧节点的能力。
 */
export type ServerFeatures = {
  /** fork 支持 auth::revoke_record / auth::revoke_subject 即时断连。 */
  authRevocation: boolean;
  /** fork 支持 /_internal/catalog-mode 运行时切换。 */
  catalogMode: boolean;
};

const UNSUPPORTED: ServerFeatures = { authRevocation: false, catalogMode: false };

const PROBE_TIMEOUT_MS = 3_000;

let cache: Promise<ServerFeatures> | null = null;

export function resetServerFeaturesCache(): void {
  cache = null;
}

function featuresEndpoint(surrealUrl: string): string {
  const url = new URL(surrealUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/rpc\/?$/, "/");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  url.pathname += "_internal/features";
  return url.toString();
}

async function probe(): Promise<ServerFeatures> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(featuresEndpoint(env.SURREAL_URL), { signal: controller.signal });
    if (!response.ok) return UNSUPPORTED;
    const body = (await response.json()) as Record<string, unknown>;
    return {
      authRevocation: body.auth_revocation === true,
      catalogMode: body.catalog_mode === true,
    };
  } catch {
    return UNSUPPORTED;
  } finally {
    clearTimeout(timeout);
  }
}

/** 读取当前数据库节点的功能声明；进程内缓存，随 root 连接重建失效。 */
export function probeServerFeatures(): Promise<ServerFeatures> {
  if (!cache) {
    cache = probe().catch(() => UNSUPPORTED);
  }
  return cache;
}

/** 探测指定 SurrealDB URL 的节点功能（集成测试指向自备实例；失败按不支持）。 */
export async function probeServerFeaturesFromUrl(surrealUrl: string): Promise<ServerFeatures> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(featuresEndpoint(surrealUrl), { signal: controller.signal });
    if (!response.ok) return UNSUPPORTED;
    const body = (await response.json()) as Record<string, unknown>;
    return {
      authRevocation: body.auth_revocation === true,
      catalogMode: body.catalog_mode === true,
    };
  } catch {
    return UNSUPPORTED;
  } finally {
    clearTimeout(timeout);
  }
}

/** 测试与自检用：不做缓存的批量判断。 */
export const serverFeaturesUnsupported: ServerFeatures = UNSUPPORTED;
