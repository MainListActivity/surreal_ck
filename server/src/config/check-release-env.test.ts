import { describe, expect, test } from "bun:test";
import { missingReleaseEnvKeys, releaseEnvKeysFromContexts, releaseEnvKeysFromEnvironment } from "./check-release-env";
import { requiredReleaseEnvKeys } from "./feature-config";

function secretsFor(keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(keys.filter((key) => !["MEETING_GUEST_ORIGIN", "MEETING_ROSTER_ORIGIN", "PADDLE_ENVIRONMENT", "PADDLE_LIVE_AUTO_PROVISION"].includes(key))
    .map((key) => [`ORIGIN_ENV_${key}`, "configured"]));
}

describe("release env gate", () => {
  test("从 ORIGIN_ENV_* secret 重建发布链写入键且不读取值", () => {
    const keys = releaseEnvKeysFromContexts({ ORIGIN_ENV_PLATFORM_SECRET_KEY: "secret-value" }, {});
    expect(keys.has("PLATFORM_SECRET_KEY")).toBe(true);
    expect(keys.has("MEETING_GUEST_ORIGIN")).toBe(true);
    expect(keys.has("MEETING_ROSTER_ORIGIN")).toBe(true);
  });

  test("CLI 直接扫描显式注入的 process env，不序列化 secrets 上下文", () => {
    const keys = releaseEnvKeysFromEnvironment({
      ORIGIN_ENV_PLATFORM_SECRET_KEY: "secret-value",
      PADDLE_ENVIRONMENT: "production",
    });
    expect(keys.has("PLATFORM_SECRET_KEY")).toBe(true);
    expect(keys.has("PADDLE_ENVIRONMENT")).toBe(true);
  });

  test("UNSET 或空 secret 不按已配置处理", () => {
    const keys = releaseEnvKeysFromContexts({ ORIGIN_ENV_PLATFORM_SECRET_KEY: "UNSET", ORIGIN_ENV_AI_MODEL: "" }, {});
    expect(keys.has("PLATFORM_SECRET_KEY")).toBe(false);
    expect(keys.has("AI_MODEL")).toBe(false);
  });

  test("完整当前生产契约无缺失；删掉关键键时只报告键名", () => {
    const all = requiredReleaseEnvKeys();
    const secrets = secretsFor(all);
    const vars = { PADDLE_ENVIRONMENT: "production", ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "off" };
    expect(missingReleaseEnvKeys(releaseEnvKeysFromContexts(secrets, vars))).toEqual([]);

    delete secrets.ORIGIN_ENV_PLATFORM_SECRET_KEY;
    expect(missingReleaseEnvKeys(releaseEnvKeysFromContexts(secrets, vars))).toEqual(["PLATFORM_SECRET_KEY"]);
  });

  test("非阻断降级键不导致发布失败", () => {
    expect(requiredReleaseEnvKeys()).not.toContain("FUNNEL_HASH_KEY");
    expect(requiredReleaseEnvKeys()).not.toContain("EMBEDDING_API_KEY");
  });

  test("转写提供方按备选组校验：任一齐备即可，全缺才失败", () => {
    const all = requiredReleaseEnvKeys();
    const vars = { PADDLE_ENVIRONMENT: "production", ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "off" };
    const secrets = secretsFor(all);
    delete secrets.ORIGIN_ENV_MEETING_OPENAI_API_KEY;
    expect(missingReleaseEnvKeys(releaseEnvKeysFromContexts(secrets, vars))).toEqual([]);
    delete secrets.ORIGIN_ENV_MEETING_GOOGLE_SA_JSON;
    expect(missingReleaseEnvKeys(releaseEnvKeysFromContexts(secrets, vars))).toEqual(["MEETING_GOOGLE_SA_JSON|MEETING_OPENAI_API_KEY"]);
  });
});
