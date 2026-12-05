/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly PUBLIC_APP_URL?: string;
  readonly PUBLIC_PADDLE_CLIENT_TOKEN?: string;
  readonly PUBLIC_PADDLE_ENVIRONMENT?: string;
  readonly PUBLIC_PADDLE_LIVE_AUTO_PROVISION?: string;
  readonly PUBLIC_PADDLE_PRICE_MAP?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
