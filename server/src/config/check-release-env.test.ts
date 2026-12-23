import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLOUDFLARE_TURNSTILE_TEST_SITEKEYS,
  isCloudflareTurnstileTestKey,
} from "@surreal-ck/shared/public-entry";
import {
  TURNSTILE_TEST_SECRETS,
  TURNSTILE_TEST_SITEKEYS,
  forbiddenTurnstileTestEnvKeys,
  isTurnstileTestKey,
  missingReleaseEnvKeys,
  releaseEnvKeysFromContexts,
  releaseEnvKeysFromEnvironment,
} from "./check-release-env";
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

  test("阻断所有 Cloudflare Turnstile 官方测试密钥进入生产发布环境", () => {
    for (const secret of TURNSTILE_TEST_SECRETS) {
      expect(isCloudflareTurnstileTestKey(secret)).toBe(true);
      expect(forbiddenTurnstileTestEnvKeys({ ORIGIN_ENV_TURNSTILE_SECRET: secret })).toEqual(["ORIGIN_ENV_TURNSTILE_SECRET"]);
      expect(forbiddenTurnstileTestEnvKeys({ TURNSTILE_SECRET: secret })).toEqual(["TURNSTILE_SECRET"]);
    }
    for (const sitekey of CLOUDFLARE_TURNSTILE_TEST_SITEKEYS) {
      expect(isCloudflareTurnstileTestKey(sitekey)).toBe(true);
      expect(forbiddenTurnstileTestEnvKeys({ VITE_TURNSTILE_SITEKEY: sitekey })).toEqual(["VITE_TURNSTILE_SITEKEY"]);
      expect(forbiddenTurnstileTestEnvKeys({ PUBLIC_TURNSTILE_SITEKEY: sitekey })).toEqual(["PUBLIC_TURNSTILE_SITEKEY"]);
    }
    expect(isCloudflareTurnstileTestKey("gate-placeholder")).toBe(false);
    expect(isCloudflareTurnstileTestKey("0x4AAAAAAA_real_production_key")).toBe(false);
    expect(forbiddenTurnstileTestEnvKeys({ VITE_TURNSTILE_SITEKEY: "gate-placeholder" })).toEqual([]);
  });

  test("发布门禁和共享 Turnstile 规则对 37 种输入及既有混合大小写示例判定一致", () => {
    expect([...TURNSTILE_TEST_SITEKEYS]).toEqual([...CLOUDFLARE_TURNSTILE_TEST_SITEKEYS]);
    const official = [...TURNSTILE_TEST_SITEKEYS, ...TURNSTILE_TEST_SECRETS];
    const samples = [undefined, "", "   ", "gate-placeholder", "0x4AAAAAAA_real_production_key",
      ...official.flatMap(value => [value, value.toUpperCase(), value.toLowerCase(), `  ${value}\n`])];
    expect(samples).toHaveLength(37);
    for (const sample of [...samples, "  2X0000000000000000000000000000000aa  "]) {
      expect(isTurnstileTestKey(sample)).toBe(isCloudflareTurnstileTestKey(sample));
    }
  });

  test("共享浏览器模块不含官方 dummy secret 的明文，但仍拒绝全部官方值", () => {
    const shared = readFileSync(resolve(import.meta.dir, "../../../shared/src/public-entry.ts"), "utf8");
    const backendFixtures = [...TURNSTILE_TEST_SECRETS];
    const containsAnySecret = backendFixtures.some(value => shared.toUpperCase().includes(value.toUpperCase()));
    expect(containsAnySecret).toBe(false);
    for (const secret of backendFixtures) expect(isCloudflareTurnstileTestKey(secret)).toBe(true);
  });

  test("模拟 deploy-production sparse-checkout（无 node_modules）仍可独立执行", () => {
    const srcDir = resolve(import.meta.dir);
    const isolatedDir = mkdtempSync(join(tmpdir(), "check-release-env-"));
    try {
      copyFileSync(join(srcDir, "check-release-env.ts"), join(isolatedDir, "check-release-env.ts"));
      copyFileSync(join(srcDir, "feature-config.ts"), join(isolatedDir, "feature-config.ts"));
      const baseEnv: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        ...secretsFor(requiredReleaseEnvKeys()),
        PADDLE_ENVIRONMENT: "production",
        ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "off",
      };
      const ok = Bun.spawnSync(["bun", "check-release-env.ts"], { cwd: isolatedDir, env: baseEnv });
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout.toString()).toContain("production release env contract ok");

      const testSecret = TURNSTILE_TEST_SECRETS[0];
      const bad = Bun.spawnSync(["bun", "check-release-env.ts"], {
        cwd: isolatedDir,
        env: { ...baseEnv, ORIGIN_ENV_TURNSTILE_SECRET: testSecret },
      });
      expect(bad.exitCode).toBe(1);
      const err = bad.stderr.toString();
      expect(err).toContain("ORIGIN_ENV_TURNSTILE_SECRET");
      expect(err).not.toContain(testSecret);
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });

  test("build-production-sites.sh 与 check-release-env.ts CLI 均拒绝官方测试密钥且不回显值", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const script = join(repoRoot, "scripts/ci/build-production-sites.sh");
    const testSitekey = CLOUDFLARE_TURNSTILE_TEST_SITEKEYS[0];
    const buildGuard = Bun.spawnSync(["bash", script], {
      cwd: repoRoot,
      env: { ...process.env, VITE_TURNSTILE_SITEKEY: testSitekey, PUBLIC_TURNSTILE_SITEKEY: "gate-placeholder" },
    });
    expect(buildGuard.exitCode).toBe(1);
    const buildErr = buildGuard.stderr.toString();
    expect(buildErr).toContain("VITE_TURNSTILE_SITEKEY");
    expect(buildErr).not.toContain(testSitekey);

    const testSecret = TURNSTILE_TEST_SECRETS[0];
    const all = requiredReleaseEnvKeys();
    const envVars: Record<string, string> = {
      ...secretsFor(all),
      PADDLE_ENVIRONMENT: "production",
      ORIGIN_ENV_PADDLE_LIVE_AUTO_PROVISION: "off",
      ORIGIN_ENV_TURNSTILE_SECRET: testSecret,
    };
    const cliGuard = Bun.spawnSync(["bun", "server/src/config/check-release-env.ts"], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH ?? "", ...envVars },
    });
    expect(cliGuard.exitCode).toBe(1);
    const cliErr = cliGuard.stderr.toString();
    expect(cliErr).toContain("ORIGIN_ENV_TURNSTILE_SECRET");
    expect(cliErr).not.toContain(testSecret);
  });

  test("生产配置、部署脚本与前端生产入口中不得出现 Cloudflare Turnstile 测试密钥", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const testKeys = [...CLOUDFLARE_TURNSTILE_TEST_SITEKEYS, ...TURNSTILE_TEST_SECRETS];
    const targets = [
      ".env.example",
      ".github/workflows/deploy-production.yml",
      ".github/workflows/release-frontend-recovery.yml",
      "web/vite.config.ts",
      "scripts/deploy",
      "marketing",
    ];
    const scanFiles = (targetPath: string): string[] => {
      const full = join(repoRoot, targetPath);
      const st = statSync(full);
      if (st.isFile()) return [full];
      const out: string[] = [];
      for (const entry of readdirSync(full, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".astro") continue;
        const child = join(targetPath, entry.name);
        if (entry.isDirectory()) out.push(...scanFiles(child));
        else if (/\.(?:ts|tsx|js|mjs|cjs|astro|json|ya?ml|sh|py|env|example|toml)$/iu.test(entry.name)) out.push(join(repoRoot, child));
      }
      return out;
    };
    const hits: string[] = [];
    for (const target of targets) {
      for (const file of scanFiles(target)) {
        const content = readFileSync(file, "utf8");
        if (testKeys.some((key) => content.toUpperCase().includes(key.toUpperCase()))) {
          hits.push(file.slice(repoRoot.length + 1));
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
