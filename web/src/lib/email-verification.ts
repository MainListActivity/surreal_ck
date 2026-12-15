export function emailVerificationResendUrl(issuer: string | undefined, language: string): string | undefined {
  if (!issuer) return undefined;
  try {
    const url = new URL(issuer);
    const tenant = /^\/t\/([a-z0-9][a-z0-9-]*)\/?$/u.exec(url.pathname)?.[1];
    if (!tenant || url.protocol !== "https:" || url.username || url.password || !url.hostname.startsWith("o.")) return undefined;
    const page = new URL(`/email/verification/resend/${tenant}`, url);
    page.hostname = `auth.${url.hostname.slice(2)}`;
    page.searchParams.set("ui_locales", language);
    return page.href;
  } catch {
    return undefined;
  }
}
