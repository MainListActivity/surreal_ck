// 网页启动前必须读到 HTML 里的公开运行配置（缺失即整页不渲染）。自测用合成地址，
// 但走发布构建的同一校验和注入代码：配置契约再变时，自测在 PR 里就会失败。
import { injectWebRuntimeConfig, WEB_RUNTIME_CONFIG_PLACEHOLDER } from "@surreal-ck/shared/web-runtime-config";
import { hostedWebRuntimeConfig } from "../../../vite.config";

export function fixtureBuildEnv(origin: string): Record<string, string> {
  return {
    VITE_SURREAL_URL: "wss://surreal-fixture.invalid/rpc",
    VITE_OIDC_ISSUER: "https://idp-fixture.invalid",
    VITE_OIDC_CLIENT_ID: "fixture-client",
    VITE_OIDC_REDIRECT_URI: `${origin}/auth/callback`,
    VITE_OIDC_AUDIENCE: "fixture-audience",
  };
}

export function fixturePage(origin: string, body: string): string {
  const config = hostedWebRuntimeConfig(fixtureBuildEnv(origin));
  return injectWebRuntimeConfig(`<head>${WEB_RUNTIME_CONFIG_PLACEHOLDER}</head><body>${body}</body>`, config, { pageOrigin: origin });
}
