import { HostPreviewBlocked, hostPreviewHolds, hostPreviewIdpFetch, hostPreviewReadRpc, runHostExpiryPreview } from "./expiry-host-preview";

// Force a single sanitized stdout payload even on configuration/transport error. The CLI never prints
// downstream errors, credentials, emails, business rows, or even its input preservation list.
const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
console.log = console.info = console.warn = console.error = console.debug = () => {};

try {
  const slugs = hostPreviewHolds(process.argv.slice(2), process.env.TEST_KIT_EXPIRY_MODE, process.env.TEST_KIT_EXPIRY_PROTECTED_SLUGS);
  // Root invokes this as the existing service account; do not elevate checkout code/Bun from ubuntu's home.
  if (process.platform !== "linux" || !process.geteuid || process.geteuid() === 0)
    throw new HostPreviewBlocked("run_as_service_user");
  const { env } = await import("../env");
  if (env.SURREAL_NS !== "main") throw new HostPreviewBlocked("unsafe_db");
  const { PlatformSecretStore } = await import("../platform/secret-store");
  const { createProvisionTokenSource, createIdpAdminClientSource } = await import("../invitations/idp-admin-client");
  const budget = AbortSignal.timeout(120_000);
  const read = hostPreviewReadRpc({ username: env.SURREAL_ROOT_USER, password: env.SURREAL_ROOT_PASS, signal: budget });
  const secretStore = env.PLATFORM_SECRET_KEY
    ? new PlatformSecretStore(env.PLATFORM_SECRET_KEY, async (database) => read(database))
    : null;
  const baseUrl = new URL(env.IDP_ADMIN_BASE_URL ?? new URL(env.OIDC_ISSUER).origin);
  const source = createIdpAdminClientSource({ tokenSource: createProvisionTokenSource({ secretStore, envToken: env.IDP_PROVISION_TOKEN }),
    baseUrl: baseUrl.origin, fetchImpl: hostPreviewIdpFetch(baseUrl, budget) });
  let client: Awaited<ReturnType<typeof source>> | undefined;
  const result = await runHostExpiryPreview({
    db: read("_system"), wsDb: async (name) => read(name), now: new Date(),
    protectedEmails: env.TEST_KIT_PROTECTED_EMAILS ?? [], protectedSubjects: env.TEST_KIT_MONITOR_SUBJECTS ?? [], protectedSlugs: slugs,
  }, async (subject) => {
    if (client === undefined) client = await source();
    if (!client) throw new HostPreviewBlocked("unsafe_idp");
    return client.testKitExpiry(subject, false);
  });
  budget.throwIfAborted();
  // Keep classification evidence for the operator, but never treat a partial read as authorization to enable.
  if (result.rows.some((row) => row.reason === "evidence_unavailable" || row.reason === "inventory_limit")) process.exitCode = 2;
  emit(result);
} catch (error) {
  process.exitCode = 2;
  emit({ error: "preview_blocked", reason: error instanceof HostPreviewBlocked ? error.code : "evidence_unavailable" });
}
