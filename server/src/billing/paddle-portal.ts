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
    throw new HttpError(409, "paddle-portal-unavailable", "This workspace has no verified Paddle customer for the portal");
  }

  const { api, portal } = origins[environment];
  const failed = () => new HttpError(502, "paddle-portal-failed", "Paddle could not create a customer portal session");
  try {
    const response = await fetcher(new URL(`/customers/${customerId}/portal-sessions`, api), {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Paddle-Version": "1" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    if (response.status === 201) {
      const { data: result } = portalResponse.safeParse(await response.json());
      const link = result && URL.parse(result.data.urls.general.overview);
      if (link?.origin === portal && !link.username && !link.password
          && link.searchParams.get("token") && result?.data.customer_id === customerId) {
        return link.href;
      }
    }
  } catch {
    // 上游响应或异常可能含凭证和临时链接。
    throw failed();
  }
  throw failed();
}
