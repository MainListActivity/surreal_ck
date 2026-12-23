import { injectWebRuntimeConfig, WEB_RUNTIME_CONFIG_PLACEHOLDER } from "@surreal-ck/shared/web-runtime-config";
import type { SelfHostRelease } from "./bundle";

type WebRelease = Pick<SelfHostRelease, "appDomain" | "oidc" | "version">;

/** Render only public values from a verified release, never installation authority or hosted defaults. */
export function privateWebRuntimeVariables(release: WebRelease): Record<string, string> {
  if (release.version === 1) return { web_release_format: "1" };
  const pageOrigin = `https://${release.appDomain}`;
  const block = injectWebRuntimeConfig(WEB_RUNTIME_CONFIG_PLACEHOLDER, {
    schemaVersion: 1,
    mode: "self-hosted",
    apiBaseUrl: "",
    surrealUrl: `wss://${release.appDomain}/rpc`,
    oidc: {
      issuer: release.oidc.issuer,
      clientId: release.oidc.clientId,
      audience: release.oidc.audience,
      redirectUri: `${pageOrigin}/auth/callback`,
    },
  }, { pageOrigin });
  return { web_release_format: "2", web_runtime_block: Buffer.from(block).toString("base64") };
}
