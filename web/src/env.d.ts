/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SURREAL_LOG_QUERIES?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
