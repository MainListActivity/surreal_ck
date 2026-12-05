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
