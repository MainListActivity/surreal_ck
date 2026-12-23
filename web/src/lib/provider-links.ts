import { getWebRuntimeConfig } from "../runtime-config";
import type { WebRuntimeConfig } from "@surreal-ck/shared/web-runtime-config";

const links = {
  status: "https://status.maplayer.top/",
  trial: "https://www.maplayer.top/zh/trial/",
  earlyAccess: "https://www.maplayer.top/early-access/",
  pricing: "https://www.maplayer.top/pricing/",
} as const;

type Mode = WebRuntimeConfig["mode"];

export function hostedProviderEnabled(mode: Mode | undefined = getWebRuntimeConfig()?.mode): boolean {
  return mode === "hosted";
}

/** Use deployment state, never a host-name guess or a hosted fallback. */
export function hostedProviderLink(key: keyof typeof links, mode?: Mode): string | undefined {
  return hostedProviderEnabled(mode) ? links[key] : undefined;
}
