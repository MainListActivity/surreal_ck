import { PRODUCTION_FEATURE_CONFIG_RULES, requiredReleaseEnvKeys } from "./feature-config";

function jsonObject(name: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(process.env[name] ?? "{}");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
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
  const available = releaseEnvKeysFromContexts(jsonObject("ALL_SECRETS"), jsonObject("ALL_VARS"));
  const missing = missingReleaseEnvKeys(available);
  if (missing.length) {
    console.error(`production release env missing required keys: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`production release env contract ok (${requiredReleaseEnvKeys().length} keys)`);
}
