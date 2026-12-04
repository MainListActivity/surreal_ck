import type { ServerEnv } from "../env";

export type PaddleEnvironment = NonNullable<ServerEnv["PADDLE_ENVIRONMENT"]>;
export type PaddleConfig = { environment: PaddleEnvironment; apiKey: string };
export type PaddleFetcher = (url: URL, init: RequestInit) => Promise<Response>;

export const PADDLE_API_ORIGINS = {
  sandbox: "https://sandbox-api.paddle.com",
  production: "https://api.paddle.com",
} satisfies Record<PaddleEnvironment, string>;
