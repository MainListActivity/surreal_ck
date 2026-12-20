import { PRODUCTION_FEATURE_CONFIG_RULES, requiredReleaseEnvKeys } from "./feature-config";

// deploy-production.yml 在 sparse-checkout: server/src/config 且不安装 node_modules 的环境下直接执行本文件，
// 因此在此内联官方测试密钥集合与匹配规则，不得引入包外依赖；一致性由 check-release-env.test.ts 与 @surreal-ck/shared/public-entry 断言。
export const TURNSTILE_TEST_SITEKEYS = [
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
] as const;

export const TURNSTILE_TEST_SECRETS = [
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
] as const;

const TURNSTILE_TEST_KEY_SET = new Set<string>([
  ...TURNSTILE_TEST_SITEKEYS,
  ...TURNSTILE_TEST_SECRETS,
].map((value) => value.toUpperCase()));

const TURNSTILE_TEST_KEY_RE = /^[123]x0{18,}(?:AA|AB|BB|FF)$/iu;

export function isTurnstileTestKey(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return TURNSTILE_TEST_KEY_SET.has(trimmed.toUpperCase())
    || TURNSTILE_TEST_KEY_RE.test(trimmed);
}

const TURNSTILE_ENV_KEYS = [
  "ORIGIN_ENV_TURNSTILE_SECRET",
  "TURNSTILE_SECRET",
  "VITE_TURNSTILE_SITEKEY",
  "PUBLIC_TURNSTILE_SITEKEY",
] as const;

/** 仅返回命中 Cloudflare 官方测试密钥的环境变量名，绝不回显密钥值。 */
export function forbiddenTurnstileTestEnvKeys(values: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const key of TURNSTILE_ENV_KEYS) {
    const value = values[key];
    if (typeof value === "string" && isTurnstileTestKey(value)) hits.push(key);
  }
  return hits;
}

function configured(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "" && value !== "UNSET";
}

export function releaseEnvKeysFromContexts(secrets: Record<string, unknown>, vars: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  for (const [name, value] of Object.entries(secrets)) {
    if (name.startsWith("ORIGIN_ENV_") && configured(value)) keys.add(name.slice("ORIGIN_ENV_".length));
  }

  // deploy-origin.yml 的确定性非密钥增改；与 workflow 保持同源契约测试覆盖。
  keys.add("MEETING_GUEST_ORIGIN");
  keys.add("MEETING_ROSTER_ORIGIN");
  if (configured(vars.PADDLE_ENVIRONMENT)) keys.add("PADDLE_ENVIRONMENT");
  if (configured(vars.ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION)) keys.add("PADDLE_LIVE_AUTO_PROVISION");
  return keys;
}

export function releaseEnvKeysFromEnvironment(values: Record<string, unknown>): Set<string> {
  return releaseEnvKeysFromContexts(values, values);
}

export function missingReleaseEnvKeys(available: ReadonlySet<string>): string[] {
  const missing: string[] = [];
  for (const rule of PRODUCTION_FEATURE_CONFIG_RULES.filter((item) => item.gate)) {
    for (const key of rule.releaseKeys) {
      if (!available.has(key)) missing.push(key);
    }
    const alternatives = rule.releaseAnyOf ?? [];
    if (alternatives.length && !alternatives.some((alternative) => alternative.every((key) => available.has(key)))) {
      missing.push(alternatives.map((alternative) => alternative.join("+")).join("|"));
    }
  }
  return [...new Set(missing)].sort();
}

if (import.meta.main) {
  const testKeys = forbiddenTurnstileTestEnvKeys(process.env);
  if (testKeys.length) {
    console.error(`production release env must not use Cloudflare Turnstile test keys: ${testKeys.join(", ")}`);
    process.exit(1);
  }
  const available = releaseEnvKeysFromEnvironment(process.env);
  const missing = missingReleaseEnvKeys(available);
  if (missing.length) {
    console.error(`production release env missing required keys: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`production release env contract ok (${requiredReleaseEnvKeys().length} keys)`);
}
