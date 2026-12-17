import { workspacePath } from "./route";

/** Only the workspace which received the email rejection may restart sign-in here.
 * The caller supplies two workspace slugs, never a return URL from the browser or IdP. */
export function checkoutReauthenticationPath(currentSlug: string, rejectedSlug: string | null): string | undefined {
  if (currentSlug !== rejectedSlug || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(currentSlug)) return undefined;
  return workspacePath(currentSlug, "admin");
}

export function emailVerificationResendUrl(issuer: string | undefined, language: string): string | undefined {
  if (!issuer) return undefined;
  try {
    const url = new URL(issuer);
    const tenant = /^\/t\/([a-z0-9][a-z0-9-]*)\/?$/u.exec(url.pathname)?.[1];
    if (!tenant || url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.startsWith("o.")) return undefined;
    const page = new URL(`/email/verification/resend/${tenant}`, url);
    page.hostname = `auth.${url.hostname.slice(2)}`;
    page.searchParams.set("ui_locales", language);
    return page.href;
  } catch {
    return undefined;
  }
}
