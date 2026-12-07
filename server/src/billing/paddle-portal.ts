import { z } from "zod";
import { HttpError } from "../http-error";
import type { PaddleEnvironment } from "./paddle-store";

const origins = {
  sandbox: { api: "https://sandbox-api.paddle.com", portal: "https://sandbox-customer-portal.paddle.com" },
  production: { api: "https://api.paddle.com", portal: "https://customer-portal.paddle.com" },
} satisfies Record<PaddleEnvironment, { api: string; portal: string }>;

const portalResponse = z.object({
  data: z.object({
    customer_id: z.string(),
    urls: z.object({ general: z.object({ overview: z.string() }) }),
  }),
});

export async function createPaddlePortalSession(
  input: { environment: PaddleEnvironment; apiKey: string; customerId: string; signal: AbortSignal },
  fetcher: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
  const { environment, apiKey, customerId, signal } = input;
  if (!/^ctm_[a-z0-9]{26}$/u.test(customerId)) {
    throw new HttpError(403, "paddle-portal-forbidden", "当前工作区没有已核验的 Paddle 客户。");
  }

  const { api, portal } = origins[environment];
  const failed = () => new HttpError(502, "paddle-portal-failed", "Paddle could not create a customer portal session");
  let response: Response;
  try {
    response = await fetcher(new URL(`/customers/${customerId}/portal-sessions`, api), {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
  } catch {
    throw failed();
  }
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(502, "paddle-portal-permission", "请检查当前环境的 Paddle API 密钥是否具有 customer_portal_session.write 权限。");
  }
  if (response.status === 201) {
    try {
      const { data: result } = portalResponse.safeParse(await response.json());
      const link = result && URL.parse(result.data.urls.general.overview);
      if (link?.origin === portal && !link.username && !link.password
          && link.searchParams.get("token") && result?.data.customer_id === customerId) {
        return link.href;
      }
    } catch {
      // 不记录可能含凭证和临时链接的上游响应。
      throw failed();
    }
  }
  throw failed();
}
