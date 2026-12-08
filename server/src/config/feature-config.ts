import type { ServerEnv } from "../env";

export type ServerEnvKey = keyof ServerEnv;

type EnvValues = Partial<Record<ServerEnvKey, unknown>>;

export type FeatureConfigRule = {
  /** 对外可见的稳定功能标识；不得包含配置值。 */
  feature: string;
  /** 全部必须具备的 env 键。数组值（如 TURN_URLS）为空也按缺失处理。 */
  keys: readonly ServerEnvKey[];
  /** 任一组齐备即可；用于多提供方能力。 */
  anyOf?: readonly (readonly ServerEnvKey[])[];
  /** 需要读取功能开关/默认值的自定义判定；返回导致功能不可用的缺失键。 */
  missing?: (values: EnvValues) => readonly ServerEnvKey[];
  /** 该功能缺失是否应阻止生产激活。仅用于真正核心、无安全降级语义的能力。 */
  gate: boolean;
  /** 发布链 authoritative 管理的必备键；GitHub precheck 只检查这些键，不把主机持久密钥误判为缺失。 */
  releaseKeys: readonly ServerEnvKey[];
  /** 发布链 authoritative 管理的备选键组；任一组齐备即可。 */
  releaseAnyOf?: readonly (readonly ServerEnvKey[])[];
};

const keys = <T extends readonly ServerEnvKey[]>(value: T): T => value;

function missingEndpointProbeKeys(values: EnvValues): readonly ServerEnvKey[] {
  if (values.INTERNAL_AI_ENDPOINT_PROBE_ENABLED !== "1") return [];
  const required = keys(["ENDPOINT_PROBE_TEMPORARY_GRANTOR_SUBJECT", "ENDPOINT_PROBE_TEMPORARY_GRANTEE_SUBJECT"]);
  return required.filter((key) => {
    const value = values[key];
    return typeof value !== "string" || !value.trim();
  });
}

function missingTranscriptionKeys(values: EnvValues): readonly ServerEnvKey[] {
  const configured = (key: ServerEnvKey) => {
    const value = values[key];
    return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null;
  };
  const selected = String(values.MEETING_TRANSCRIBE_PROVIDERS ?? "google,openai")
    .split(",")
    .map((provider) => provider.trim())
    .filter(Boolean);
  const required: ServerEnvKey[] = [];
  if (selected.includes("google")) required.push("MEETING_GOOGLE_SA_JSON");
  if (selected.includes("openai")) required.push("MEETING_OPENAI_API_KEY");
  return required.some((key) => configured(key)) ? [] : required;
}

/**
 * 生产功能配置契约。这里不是「所有 optional 都必须配置」：只有产品上线语义
 * 依赖、缺失时会静默禁用/降级的功能才进入清单。要 intentionally 关闭某项，
 * 必须同时在这里移除/调整，使取舍进入代码评审。
 */
export const PRODUCTION_FEATURE_CONFIG_RULES: readonly FeatureConfigRule[] = [
  {
    feature: "oidc-token-exchange",
    keys: keys(["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_TOKEN_ENDPOINT"]),
    gate: true,
    // confidential client 属于主机/密钥设施持久配置；GitHub precheck 看不到也不应误判。
    releaseKeys: keys([]),
  },
  {
    feature: "ops-console-auth",
    keys: keys(["OIDC_OPS_AUDIENCE"]),
    gate: true,
    releaseKeys: keys([]),
  },
  {
    feature: "edge-proxy-trust",
    keys: keys(["EDGE_PROXY_SECRET"]),
    gate: true,
    releaseKeys: keys(["EDGE_PROXY_SECRET"]),
  },
  {
    feature: "workspace-invitation-provision",
    keys: keys([]),
    // env 只能证明「配置面存在」；密封仓内是否已有现行 token 是数据面事实，由运营路由继续 fail closed。
    anyOf: [keys(["PLATFORM_SECRET_KEY"]), keys(["IDP_PROVISION_TOKEN"])],
    gate: true,
    releaseKeys: keys([]),
    releaseAnyOf: [keys(["PLATFORM_SECRET_KEY"]), keys(["IDP_PROVISION_TOKEN"])],
  },
  {
    feature: "meeting-guest",
    keys: keys(["PLATFORM_SECRET_KEY", "MEETING_GUEST_ORIGIN"]),
    gate: true,
    releaseKeys: keys(["PLATFORM_SECRET_KEY", "MEETING_GUEST_ORIGIN"]),
  },
  {
    feature: "meeting-roster",
    keys: keys(["MEETING_ROSTER_PEPPER", "MEETING_ROSTER_ORIGIN"]),
    gate: true,
    // pepper 属于主机/密钥设施持久配置；公开同源入口由发布链确定性写入。
    releaseKeys: keys(["MEETING_ROSTER_ORIGIN"]),
  },
  {
    feature: "meeting-evidence",
    keys: keys(["MEETING_EVIDENCE_DIR", "MEETING_EVIDENCE_MASTER_KEY"]),
    gate: true,
    releaseKeys: keys([]),
  },
  {
    feature: "meeting-recording",
    keys: keys(["MEETING_EGRESS_SPOOL", "MEETING_SFU_PRIVATE_URL", "MEETING_SFU_KEY", "MEETING_SFU_SECRET"]),
    gate: true,
    releaseKeys: keys([]),
  },
  {
    feature: "meeting-sfu",
    keys: keys(["MEETING_SFU_PRIVATE_URL", "MEETING_SFU_SIGNAL_URL", "MEETING_SFU_APP_ORIGIN", "MEETING_SFU_KEY", "MEETING_SFU_SECRET"]),
    gate: true,
    releaseKeys: keys([]),
  },
  {
    feature: "meeting-turn",
    keys: keys(["TURN_SHARED_SECRET", "TURN_URLS"]),
    // 直连/ host candidate 仍可工作；TURN 缺失是媒体可达性降级，不阻断整站发布。
    gate: false,
    releaseKeys: keys([]),
  },
  {
    feature: "meeting-transcription",
    keys: keys([]),
    missing: missingTranscriptionKeys,
    gate: true,
    releaseKeys: keys([]),
    releaseAnyOf: [keys(["MEETING_GOOGLE_SA_JSON"]), keys(["MEETING_OPENAI_API_KEY"])],
  },
  {
    feature: "meeting-minutes",
    keys: keys(["MEETING_GOOGLE_SA_JSON"]),
    gate: false,
    releaseKeys: keys(["MEETING_GOOGLE_SA_JSON"]),
  },
  {
    feature: "ai-chat",
    keys: keys(["AI_PROVIDER", "AI_MODEL", "AI_API_KEY", "AI_DELIVERY_KEY"]),
    gate: true,
    releaseKeys: keys(["AI_PROVIDER", "AI_MODEL", "AI_API_KEY", "AI_DELIVERY_KEY"]),
  },
  {
    feature: "internal-ai-company-status",
    keys: keys(["INTERNAL_AI_COMPANY_STATUS_URL"]),
    gate: true,
    releaseKeys: keys(["INTERNAL_AI_COMPANY_STATUS_URL"]),
  },
  {
    feature: "ai-decision-model",
    keys: keys(["TYPESAFE_API_KEY"]),
    // 缺省时意图分类退化为纯 LLM；AI 仍可用，属于质量/成本降级而非发布阻断。
    gate: false,
    releaseKeys: keys(["TYPESAFE_API_KEY"]),
  },
  {
    feature: "internal-ai-endpoint-probe",
    keys: keys([]),
    missing: missingEndpointProbeKeys,
    // 默认关闭；只有显式打开探针时，两个引导主体才成为必需配置。
    gate: true,
    releaseKeys: keys([]),
  },
  {
    feature: "resource-embedding",
    keys: keys(["EMBEDDING_API_KEY"]),
    gate: false,
    releaseKeys: keys([]),
  },
  {
    feature: "claims-portal",
    keys: keys(["CLAIMS_PORTAL_TOKEN_PEPPER"]),
    gate: true,
    releaseKeys: keys(["CLAIMS_PORTAL_TOKEN_PEPPER"]),
  },
  {
    feature: "claims-attachments",
    keys: keys([
      "CLAIMS_ATTACHMENT_ACCOUNT_ID",
      "CLAIMS_ATTACHMENT_ACCESS_KEY_ID",
      "CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY",
      "CLAIMS_ATTACHMENT_BUCKET",
      "CLAIMS_ATTACHMENT_ENDPOINT",
    ]),
    gate: true,
    releaseKeys: keys([
      "CLAIMS_ATTACHMENT_ACCOUNT_ID",
      "CLAIMS_ATTACHMENT_ACCESS_KEY_ID",
      "CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY",
      "CLAIMS_ATTACHMENT_BUCKET",
      "CLAIMS_ATTACHMENT_ENDPOINT",
    ]),
  },
  {
    feature: "paddle-billing",
    keys: keys(["PADDLE_ENVIRONMENT", "PADDLE_API_KEY", "PADDLE_WEBHOOK_SECRET"]),
    gate: true,
    releaseKeys: keys(["PADDLE_ENVIRONMENT", "PADDLE_API_KEY", "PADDLE_WEBHOOK_SECRET"]),
  },
  {
    feature: "delivery-control",
    keys: keys(["DELIVERY_UPLOAD_URL", "DELIVERY_CONTROL_TOKEN_SHA256"]),
    gate: true,
    releaseKeys: keys(["DELIVERY_UPLOAD_URL", "DELIVERY_CONTROL_TOKEN_SHA256"]),
  },
  {
    feature: "ops-alert-company",
    keys: keys(["OPS_ALERT_COMPANY_URL", "OPS_ALERT_COMPANY_KEY"]),
    gate: true,
    releaseKeys: keys(["OPS_ALERT_COMPANY_URL", "OPS_ALERT_COMPANY_KEY"]),
  },
  {
    feature: "trial-request",
    keys: keys(["TRIAL_REQUEST_ORIGIN", "TRIAL_FEEDBACK_URL", "TURNSTILE_SECRET", "TURNSTILE_HOSTNAMES"]),
    gate: true,
    releaseKeys: keys(["TRIAL_REQUEST_ORIGIN", "TRIAL_FEEDBACK_URL", "TURNSTILE_SECRET", "TURNSTILE_HOSTNAMES"]),
  },
  {
    feature: "content-publishing",
    keys: keys(["CONTENT_PUBLISHER_SECRET"]),
    gate: true,
    releaseKeys: keys(["CONTENT_PUBLISHER_SECRET"]),
  },
  {
    feature: "funnel-analytics",
    keys: keys(["FUNNEL_HASH_KEY"]),
    gate: false,
    releaseKeys: keys(["FUNNEL_HASH_KEY"]),
  },
] as const;

export type FeatureConfigGap = {
  feature: string;
  missingKeys: string[];
  gate: boolean;
};

function hasValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null;
}

function missingFromKeys(values: EnvValues, required: readonly ServerEnvKey[]): string[] {
  return required.filter((key) => !hasValue(values[key]));
}

export function auditFeatureConfig(values: EnvValues, rules: readonly FeatureConfigRule[] = PRODUCTION_FEATURE_CONFIG_RULES): FeatureConfigGap[] {
  return rules.flatMap((rule) => {
    const missing = new Set(missingFromKeys(values, rule.keys));
    if (rule.missing) {
      for (const key of rule.missing(values)) missing.add(key);
    }
    if (rule.anyOf?.length) {
      const satisfied = rule.anyOf.some((group) => missingFromKeys(values, group).length === 0);
      if (!satisfied) {
        for (const group of rule.anyOf) for (const key of group) missing.add(key);
      }
    }
    return missing.size ? [{ feature: rule.feature, missingKeys: [...missing].sort(), gate: rule.gate }] : [];
  });
}

export function requiredReleaseEnvKeys(rules: readonly FeatureConfigRule[] = PRODUCTION_FEATURE_CONFIG_RULES): string[] {
  return [...new Set(rules.filter((rule) => rule.gate).flatMap((rule) => [
    ...rule.releaseKeys,
    ...(rule.releaseAnyOf ?? []).flat(),
  ]))].sort();
}
