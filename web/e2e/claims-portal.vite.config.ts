import { mergeConfig } from "vite";
import base, { hostedWebRuntimeConfig, publicRuntimeHtml } from "../vite.config";
import { testSitekey } from "./turnstile-fixture";

export default mergeConfig(base, {
  envDir: false,
  envPrefix: [],
  plugins: [publicRuntimeHtml(() => hostedWebRuntimeConfig({
    VITE_SURREAL_URL: "ws://127.0.0.1:18763/rpc",
    VITE_OIDC_ISSUER: "http://127.0.0.1:18763/idp",
    VITE_OIDC_CLIENT_ID: "claims-browser-fixture",
    VITE_OIDC_AUDIENCE: "claims-browser-fixture",
    VITE_OIDC_REDIRECT_URI: "http://127.0.0.1:18763/auth/callback",
    VITE_TURNSTILE_SITEKEY: testSitekey,
  })!)],
  build: { outDir: "../dist/claims-portal-browser", emptyOutDir: true },
});
