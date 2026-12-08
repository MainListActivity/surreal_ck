import { describe, expect, test } from "bun:test";
import { auditFeatureConfig, PRODUCTION_FEATURE_CONFIG_RULES, requiredReleaseEnvKeys } from "./feature-config";

const fullValues = Object.fromEntries([
  "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_TOKEN_ENDPOINT", "OIDC_OPS_AUDIENCE", "EDGE_PROXY_SECRET",
  "IDP_PROVISION_TOKEN", "INTERNAL_AI_COMPANY_STATUS_URL", "TYPESAFE_API_KEY",
  "PLATFORM_SECRET_KEY", "MEETING_GUEST_ORIGIN", "MEETING_ROSTER_PEPPER", "MEETING_ROSTER_ORIGIN",
  "MEETING_EVIDENCE_DIR", "MEETING_EVIDENCE_MASTER_KEY", "MEETING_EGRESS_SPOOL",
  "MEETING_SFU_PRIVATE_URL", "MEETING_SFU_SIGNAL_URL", "MEETING_SFU_APP_ORIGIN", "MEETING_SFU_KEY", "MEETING_SFU_SECRET",
  "TURN_SHARED_SECRET", "MEETING_GOOGLE_SA_JSON", "MEETING_OPENAI_API_KEY",
  "AI_PROVIDER", "AI_MODEL", "AI_API_KEY", "AI_DELIVERY_KEY", "EMBEDDING_API_KEY",
  "CLAIMS_PORTAL_TOKEN_PEPPER", "CLAIMS_ATTACHMENT_ACCOUNT_ID", "CLAIMS_ATTACHMENT_ACCESS_KEY_ID",
  "CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY", "CLAIMS_ATTACHMENT_BUCKET", "CLAIMS_ATTACHMENT_ENDPOINT",
  "PADDLE_ENVIRONMENT", "PADDLE_API_KEY", "PADDLE_WEBHOOK_SECRET",
  "DELIVERY_UPLOAD_URL", "DELIVERY_CONTROL_TOKEN_SHA256", "OPS_ALERT_COMPANY_URL", "OPS_ALERT_COMPANY_KEY",
  "TRIAL_REQUEST_ORIGIN", "TRIAL_FEEDBACK_URL", "TURNSTILE_SECRET", "TURNSTILE_HOSTNAMES",
  "CONTENT_PUBLISHER_SECRET", "FUNNEL_HASH_KEY",
].map((key) => [key, "configured"]));

describe("production feature config contract", () => {
  test("功能标识稳定且 releaseKeys 是规则键的子集或独立发布链键", () => {
    const features = PRODUCTION_FEATURE_CONFIG_RULES.map((rule) => rule.feature);
    expect(new Set(features).size).toBe(features.length);
    expect(requiredReleaseEnvKeys()).toContain("MEETING_GUEST_ORIGIN");
    expect(requiredReleaseEnvKeys()).toContain("MEETING_ROSTER_ORIGIN");
  });

  test("完整配置没有缺口", () => {
    expect(auditFeatureConfig({ ...fullValues, TURN_URLS: ["turn:media.example:3478"] })).toEqual([]);
  });

  test("MEETING_GUEST_ORIGIN 缺失时报告 meeting-guest 而不泄露值", () => {
    const gaps = auditFeatureConfig({ ...fullValues, TURN_URLS: ["turn:media.example:3478"], MEETING_GUEST_ORIGIN: undefined });
    expect(gaps).toEqual([{ feature: "meeting-guest", missingKeys: ["MEETING_GUEST_ORIGIN"], gate: true }]);
  });

  test("TURN_URLS 空数组按缺失处理", () => {
    const gaps = auditFeatureConfig({ ...fullValues, TURN_URLS: [] });
    expect(gaps.some((gap) => gap.feature === "meeting-turn" && gap.missingKeys.includes("TURN_URLS"))).toBe(true);
  });

  test("转写允许 Google 或 OpenAI 任一提供方齐备", () => {
    const values = { ...fullValues, TURN_URLS: ["turn:media.example:3478"], MEETING_GOOGLE_SA_JSON: undefined, MEETING_OPENAI_API_KEY: undefined };
    const gaps = auditFeatureConfig(values);
    const transcription = gaps.find((gap) => gap.feature === "meeting-transcription");
    expect(transcription?.gate).toBe(true);
    expect(transcription?.missingKeys).toEqual(["MEETING_GOOGLE_SA_JSON", "MEETING_OPENAI_API_KEY"]);
    expect(auditFeatureConfig({ ...values, MEETING_OPENAI_API_KEY: "configured" })
      .some((gap) => gap.feature === "meeting-transcription")).toBe(false);
  });

  test("endpoint probe 只有显式开启时才要求两个引导主体", () => {
    const base = { ...fullValues, TURN_URLS: ["turn:media.example:3478"] };
    expect(auditFeatureConfig(base).some((gap) => gap.feature === "internal-ai-endpoint-probe")).toBe(false);
    const enabled = auditFeatureConfig({ ...base, INTERNAL_AI_ENDPOINT_PROBE_ENABLED: "1" });
    expect(enabled.find((gap) => gap.feature === "internal-ai-endpoint-probe")?.missingKeys)
      .toEqual(["ENDPOINT_PROBE_TEMPORARY_GRANTEE_SUBJECT", "ENDPOINT_PROBE_TEMPORARY_GRANTOR_SUBJECT"]);
  });

  test("转写只按启用的提供方判定缺失", () => {
    const gaps = auditFeatureConfig({
      ...fullValues,
      TURN_URLS: ["turn:media.example:3478"],
      MEETING_TRANSCRIBE_PROVIDERS: "openai",
      MEETING_GOOGLE_SA_JSON: undefined,
      MEETING_OPENAI_API_KEY: undefined,
    });
    expect(gaps.find((gap) => gap.feature === "meeting-transcription")?.missingKeys).toEqual(["MEETING_OPENAI_API_KEY"]);
  });
});
