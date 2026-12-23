import { describe, expect, test } from "bun:test";
import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOUDFLARE_TURNSTILE_TEST_SITEKEYS } from "@surreal-ck/shared/public-entry";
import { TURNSTILE_TEST_SECRETS } from "../config/check-release-env";
import { getClaimsAttachmentConfig, getClaimsPortalPepper, getPrivateClaimsTurnstileConfig } from "./config";

describe("claims-portal config", () => {
  test("pepper 缺省或过短 → null", () => {
    expect(getClaimsPortalPepper({ CLAIMS_PORTAL_TOKEN_PEPPER: undefined })).toBeNull();
    expect(getClaimsPortalPepper({ CLAIMS_PORTAL_TOKEN_PEPPER: "short" })).toBeNull();
    expect(
      getClaimsPortalPepper({ CLAIMS_PORTAL_TOKEN_PEPPER: "x".repeat(32) }),
    ).toBe("x".repeat(32));
  });

  test("附件五键缺一 → null", () => {
    const full = {
      CLAIMS_ATTACHMENT_ACCOUNT_ID: "acc",
      CLAIMS_ATTACHMENT_ACCESS_KEY_ID: "key",
      CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY: "secret",
      CLAIMS_ATTACHMENT_BUCKET: "bucket",
      CLAIMS_ATTACHMENT_ENDPOINT: "https://r2.example",
    };
    expect(getClaimsAttachmentConfig(full)?.bucket).toBe("bucket");
    expect(getClaimsAttachmentConfig({ ...full, CLAIMS_ATTACHMENT_BUCKET: undefined })).toBeNull();
    expect(getClaimsAttachmentConfig({ ...full, CLAIMS_ATTACHMENT_ENDPOINT: undefined })).toBeNull();
  });
});

test("缺配置、SaaS、错误域名、不安全文件或官方测试密钥不会准备私有验证器", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turnstile-config-"));
  const enabled = { DEPLOYMENT_MODE: "self-host" as const, SELF_HOST_CLAIMS_TURNSTILE: "on",
    SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME: "app.customer.example" };
  const sitekeyPath = join(directory, "sitekey");
  const secretPath = join(directory, "secret");
  const write = (path: string, value: string) => writeFile(path, value, { mode: 0o600 });
  const site = "fixture-site".repeat(2);
  const key = "fixture-secret".repeat(3);
  const read = (source = enabled) => getPrivateClaimsTurnstileConfig(source, directory);
  try {
    expect(read()).toBeUndefined();
    await write(sitekeyPath, site);
    expect(read()).toBeUndefined();
    await write(secretPath, key + "\n");
    const valid = read();
    expect(valid?.siteKey).toBe(site);
    expect(valid?.hostname).toBe("app.customer.example");
    expect(valid?.secret === key).toBe(true);
    expect(read({ ...enabled, SELF_HOST_CLAIMS_TURNSTILE: "off" })).toBeUndefined();
    expect(getPrivateClaimsTurnstileConfig({ ...enabled, DEPLOYMENT_MODE: "saas" }, directory)).toBeUndefined();
    for (const hostname of ["", "localhost", "127.0.0.1", "https://app.customer.example", "app.customer.example:443",
      "*.customer.example", "app.customer.example.", "APP.customer.example"]) {
      expect(read({ ...enabled, SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME: hostname })).toBeUndefined();
    }
    for (const value of [...TURNSTILE_TEST_SECRETS, key + "\n\n", "x".repeat(258), "wrong format", key + "\0"]) {
      await write(secretPath, value);
      expect(read()).toBeUndefined();
    }
    await write(secretPath, site + "\n");
    expect(read()).toBeUndefined();
    await write(secretPath, key);
    await write(sitekeyPath, "a".repeat(33));
    expect(read()).toBeUndefined();
    for (const dummy of CLOUDFLARE_TURNSTILE_TEST_SITEKEYS) {
      await write(sitekeyPath, dummy);
      expect(read()).toBeUndefined();
    }
    await write(sitekeyPath, site);
    await chmod(secretPath, 0o644);
    expect(read()).toBeUndefined();
    await chmod(secretPath, 0o600);
    await link(secretPath, join(directory, "other-name"));
    expect(read()).toBeUndefined();
    await rm(secretPath);
    await symlink(join(directory, "other-name"), secretPath);
    expect(read()).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
