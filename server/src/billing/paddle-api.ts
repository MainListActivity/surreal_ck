import { DateTime } from "surrealdb";
import { z } from "zod";
import { env, type ServerEnv } from "../env";

export type PaddleEnvironment = NonNullable<ServerEnv["PADDLE_ENVIRONMENT"]>;
export type PaddleConfig = { environment: PaddleEnvironment; apiKey: string };
export type PaddleFetcher = (url: URL, init: RequestInit) => Promise<Response>;

export const PADDLE_API_ORIGINS = {
  sandbox: "https://sandbox-api.paddle.com",
  production: "https://api.paddle.com",
} satisfies Record<PaddleEnvironment, string>;

export function paddleHostedEnvironment(
  environment = env.PADDLE_ENVIRONMENT,
  liveAutoProvision = env.PADDLE_LIVE_AUTO_PROVISION,
): PaddleEnvironment | undefined {
  return environment === "sandbox" || (environment === "production" && liveAutoProvision === "on")
    ? environment : undefined;
}

export const paddleTimestamp = z.iso.datetime({ offset: true }).transform((value) => {
  // Paddle 的时间戳可能精确到微秒。保留秒以下精度，区分同一毫秒的事件。
  const seconds = Math.floor(Date.parse(value) / 1_000);
  const fraction = value.match(/\.(\d{1,9})/u)?.[1] ?? "";
  return new DateTime([seconds, Number(fraction.padEnd(9, "0"))]);
});

const pagination = z.object({
  meta: z.object({ pagination: z.object({ has_more: z.boolean(), next: z.string().nullish() }) }),
});

export class PaddleApiError extends Error {}

export async function* paddlePages<T>(
  config: PaddleConfig,
  path: "/notification-settings" | "/notifications" | "/prices" | "/transactions",
  filters: Record<string, string>,
  item: z.ZodType<T>,
  fetcher: PaddleFetcher,
  signal: AbortSignal,
): AsyncGenerator<T[]> {
  const url = new URL(path, PADDLE_API_ORIGINS[config.environment]);
  url.search = new URLSearchParams({ ...filters, per_page: path === "/transactions" ? "30" : "200" }).toString();
  const cursors = new Set<string>();
  const schema = pagination.extend({ data: z.array(item) });
  for (;;) {
    const response = await fetcher(new URL(url), {
      method: "GET",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Paddle-Version": "1", "Skip-Count": "true" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) throw new PaddleApiError(`${path} HTTP ${response.status}`);
    const page = schema.safeParse(await response.json());
    if (!page.success) throw new PaddleApiError(`${path} 响应格式无效`);
    yield page.data.data;

    const { has_more, next } = page.data.meta.pagination;
    if (!has_more) return;
    const nextUrl = next ? URL.parse(next, url.href) : null;
    const cursor = nextUrl?.searchParams.get("after");
    if (!nextUrl || nextUrl.origin !== url.origin || nextUrl.pathname !== path || !cursor || cursors.has(cursor)) {
      throw new PaddleApiError(`${path} 分页游标无效`);
    }
    cursors.add(cursor);
    url.searchParams.set("after", cursor);
  }
}
