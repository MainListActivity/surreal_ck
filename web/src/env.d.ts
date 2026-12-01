/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string;
  readonly VITE_MEETING_STREAM_ORIGIN?: string;
  readonly VITE_SURREAL_URL: string;
  readonly VITE_SURREAL_LOG_QUERIES?: string;
  readonly VITE_OIDC_ISSUER: string;
  readonly VITE_OIDC_CLIENT_ID: string;
  readonly VITE_OIDC_REDIRECT_URI: string;
  readonly VITE_OIDC_AUDIENCE: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
