import { afterEach, beforeEach, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmod, lstat, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DeliveryLicensePayment, DeliveryLicenseRenewalRef } from "@surreal-ck/shared/delivery-order";
import { verifySelfHostedLicense, type SelfHostedEnvelope } from "@surreal-ck/shared/self-host-license";
import { imageNames, readBundle, sha256 } from "./bundle";
import { installationAudience, installationIdForLicense, paidOrderLicenseId } from "./installation-identity";
import { createLicenseRenewalWorker, generateLicenseKey, LicenseIssuer } from "./license";

const payment = {
  orderId: `txn_${"a".repeat(26)}`,
  environment: "sandbox",
  licensee: `ctm_${"b".repeat(26)}`,
  paidAt: "2024-02-29T23:59:59Z",
} satisfies DeliveryLicensePayment;

let stateDir: string;
beforeEach(async () => { stateDir = await mkdtemp(join(tmpdir(), "sck-license-")); });
afterEach(async () => { await rm(stateDir, { recursive: true, force: true }); });

test("Ed25519 签发可往返验签，并发重试复用同一文件，闰日到次年二月末", async () => {
  const pub = await generateLicenseKey(stateDir);
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => payment });
  const [issued, retry] = await Promise.all([issuer.issue(payment.orderId), issuer.issue(payment.orderId)]);
  expect(retry).toEqual(issued);
  expect(await readdir(dirname(issued.licenseFile))).toEqual(["2025-02-28.json"]);
  expect((await lstat(issued.licenseFile)).mode & 0o777).toBe(0o600);
  const signed: unknown = await Bun.file(issued.licenseFile).json();
  expect(verifySelfHostedLicense(signed, pub, issued.licenseId)).toEqual({
    licensee: payment.licensee, license_id: issued.licenseId, updates_until: "2025-02-28",
  });
  expect(() => verifySelfHostedLicense(signed, pub, "another_installation")).toThrow("does not match installation");
});

test("付款日按 UTC 计算，测试与正式订单的许可证 ID 隔离", async () => {
  await generateLicenseKey(stateDir);
  const offsetPayment = { ...payment, paidAt: "2024-03-01T01:30:00+02:00" };
  const sandbox = await new LicenseIssuer(stateDir, { licensePayment: async () => offsetPayment }).issue(payment.orderId);
  const production = await new LicenseIssuer(stateDir, {
    licensePayment: async () => ({ ...offsetPayment, environment: "production" }),
  }).issue(payment.orderId);
  expect(sandbox.updatesUntil).toBe("2025-02-28");
  expect(production.licenseId).not.toBe(sandbox.licenseId);
});

test("付款失效时拒绝签发、续费及读取已有签发结果", async () => {
  await generateLicenseKey(stateDir);
  let paid: DeliveryLicensePayment | null = null;
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => paid });
  await expect(issuer.issue(payment.orderId)).rejects.toThrow("没有有效的许可付款");
  paid = payment;
  await issuer.issue(payment.orderId);
  paid = null;
  await expect(issuer.issue(payment.orderId)).rejects.toThrow("没有有效的许可付款");
  await expect(issuer.renew(payment.orderId, "2026-02-28")).rejects.toThrow("没有有效的许可付款");
});

test("初次核验后发现退款时不发布许可证", async () => {
  await generateLicenseKey(stateDir);
  let calls = 0;
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => calls++ === 0 ? payment : null });
  await expect(issuer.issue(payment.orderId)).rejects.toThrow("没有有效的许可付款");
  const [order] = await readdir(join(stateDir, "licenses"));
  expect(await readdir(join(stateDir, "licenses", order!))).toEqual([]);
});

test("缺失、过宽权限或符号链接的签发私钥均拒绝", async () => {
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => payment });
  await expect(issuer.issue(payment.orderId)).rejects.toThrow("0600");
  const pub = await generateLicenseKey(stateDir);
  expect(createPublicKey(pub).asymmetricKeyType).toBe("ed25519");
  await expect(generateLicenseKey(stateDir)).rejects.toThrow("私钥已存在");
  const key = join(stateDir, "license-signing-key.pem");
  expect((await lstat(key)).mode & 0o777).toBe(0o600);
  await chmod(stateDir, 0o750);
  await expect(issuer.issue(payment.orderId)).rejects.toThrow("0700");
  await chmod(stateDir, 0o700);
  await chmod(key, 0o640);
  await expect(issuer.issue(payment.orderId)).rejects.toThrow("0600");
  await chmod(key, 0o600);
  const moved = `${key}.moved`;
  await rename(key, moved);
  await symlink(moved, key);
  await expect(issuer.issue(payment.orderId)).rejects.toThrow("0600");
});

test("续费用同一许可证 ID 延长日期，轮换后的公钥文件可验证新旧签名", async () => {
  const oldKey = await generateLicenseKey(stateDir);
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => payment });
  await expect(issuer.renew(payment.orderId, "2026-02-28")).rejects.toThrow("已签发");
  const first = await issuer.issue(payment.orderId);
  const previous: unknown = await Bun.file(first.licenseFile).json();
  const rotationDir = join(stateDir, "rotation");
  const newKey = await generateLicenseKey(rotationDir);
  await rename(join(rotationDir, "license-signing-key.pem"), join(stateDir, "license-signing-key.pem"));
  const [renewed, replayed] = await Promise.all([
    issuer.renew(payment.orderId, "2026-02-28"), issuer.renew(payment.orderId, "2026-02-28"),
  ]);
  expect(renewed).toEqual({ ...replayed, licenseId: first.licenseId, updatesUntil: "2026-02-28" });
  expect(await issuer.issue(payment.orderId)).toEqual(renewed);
  await expect(issuer.renew(payment.orderId, "2026-02-27")).rejects.toThrow("延长");

  const current: unknown = await Bun.file(renewed.licenseFile).json();
  const keys = `${oldKey}\n${newKey}`;
  expect(verifySelfHostedLicense(previous, keys, first.licenseId).updates_until).toBe("2025-02-28");
  expect(verifySelfHostedLicense(current, keys, first.licenseId).updates_until).toBe("2026-02-28");
  expect(() => verifySelfHostedLicense(current, oldKey, first.licenseId)).toThrow("signature invalid");
});

test("续费进程通过付款回查签发，回执中断后复用同一已签发文件", async () => {
  const publicKey = await generateLicenseKey(stateDir);
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => payment });
  const first = await issuer.issue(payment.orderId);
  const ref = { transactionId: `txn_${"c".repeat(26)}`, updatesUntil: "2026-02-28" };
  const job = { orderId: payment.orderId, licenseId: first.licenseId, ...ref };
  const checked: Array<DeliveryLicenseRenewalRef | undefined> = [];
  let finished = 0;
  const run = createLicenseRenewalWorker(stateDir, {
    claimLicenseRenewal: async () => job,
    async licensePayment(orderId, renewal) {
      expect(orderId).toBe(payment.orderId);
      checked.push(renewal);
      return payment;
    },
    async finishLicenseRenewal(renewal, signed) {
      expect({ renewal, signed }).toEqual({ renewal: ref, signed: true });
      if (finished++ === 0) throw new Error("fixture: 回执中断");
      return true;
    },
  });
  await expect(run()).rejects.toThrow("回执中断");
  await run();
  expect(checked).toEqual([ref, ref]);
  const latest = await issuer.issue(payment.orderId);
  expect(latest).toMatchObject({ licenseId: first.licenseId, updatesUntil: ref.updatesUntil });
  expect((await readdir(dirname(latest.licenseFile))).sort()).toEqual(["2025-02-28.json", "2026-02-28.json"]);
  const signed: unknown = await Bun.file(latest.licenseFile).json();
  expect(verifySelfHostedLicense(signed, publicKey, first.licenseId).updates_until).toBe(ref.updatesUntil);
});

test("续费签发前的二次核验发现冲正时保留原许可证", async () => {
  await generateLicenseKey(stateDir);
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => payment });
  const first = await issuer.issue(payment.orderId);
  const ref = { transactionId: `txn_${"d".repeat(26)}`, updatesUntil: "2026-02-28" };
  let checks = 0;
  const run = createLicenseRenewalWorker(stateDir, {
    claimLicenseRenewal: async () => ({ orderId: payment.orderId, licenseId: first.licenseId, ...ref }),
    licensePayment: async () => checks++ === 0 ? payment : null,
    async finishLicenseRenewal(renewal, signed) {
      expect({ renewal, signed }).toEqual({ renewal: ref, signed: false });
      return true;
    },
  });
  await run();
  expect(checks).toBe(2);
  expect(await issuer.issue(payment.orderId)).toEqual(first);
});

test("修改许可证载荷或签名后验签失败", async () => {
  const pub = await generateLicenseKey(stateDir);
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => payment });
  const issued = await issuer.issue(payment.orderId);
  const signed = await Bun.file(issued.licenseFile).json() as SelfHostedEnvelope;
  const license = verifySelfHostedLicense(signed, pub, issued.licenseId);
  const payload = Buffer.from(JSON.stringify({ ...license, updates_until: "2040-01-01" })).toString("base64url");
  const signature = Buffer.from(signed.signature, "base64url");
  signature.writeUInt8(signature.readUInt8(0) ^ 1);
  for (const tampered of [{ ...signed, payload }, { ...signed, signature: signature.toString("base64url") }]) {
    expect(() => verifySelfHostedLicense(tampered, pub, issued.licenseId)).toThrow("signature invalid");
  }
});

test("Paddle 安装计划装入本单许可证，手工引用不能绕过订单付款核验", async () => {
  const pub = await generateLicenseKey(stateDir);
  const oldKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  const releaseKey = generateKeyPairSync("ed25519");
  const configDigest = sha256("config");
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, config: { digest: configDigest }, layers: [] }));
  const manifestDigest = sha256(manifest);
  const index = Buffer.from(JSON.stringify({ manifests: [{ digest: manifestDigest, platform: { os: "linux", architecture: "amd64" } }] }));
  const repository = "ghcr.io/mainlistactivity/surrealdb-native-quota";
  const release = Buffer.from(JSON.stringify({
    version: 1, architecture: "amd64", appDomain: "app.example", signalDomain: "signal.example",
    oidc: { issuer: "https://oidc.example/t/test", audience: "test", clientId: "test" },
    licensePublicKey: `${oldKey}${pub}`, webDigest: sha256("web"),
    images: Object.fromEntries(imageNames.map((name) => [name, { repository, manifest: manifest.toString("base64url"), manifestDigest, configDigest }])),
    surrealdb: { index: index.toString("base64url"), receipt: { stage: "production", candidate: {
      release: "fixture", digest: sha256(index), reference: `${repository}@${sha256(index)}`,
    } } },
  }));
  const plan = {
    orderId: payment.orderId, bundleDirectory: ".", publicIPv4: "203.0.113.7",
    backup: { destination: "remote:sck", rcloneConfigFile: "rclone.conf", recipientFile: "recipient.pem" },
  };
  const planFile = join(stateDir, "plan.json");
  const releaseKeyFile = join(stateDir, "release-key.pem");
  await Promise.all([
    writeFile(planFile, JSON.stringify(plan)),
    writeFile(releaseKeyFile, releaseKey.publicKey.export({ type: "spki", format: "pem" })),
    writeFile(join(stateDir, "release.json"), JSON.stringify({
      payload: release.toString("base64url"), signature: sign(null, release, releaseKey.privateKey).toString("base64url"),
    })),
    writeFile(join(stateDir, "rclone.conf"), "[fixture]\ntype = local\n"),
    writeFile(join(stateDir, "recipient.pem"), "-----BEGIN CERTIFICATE-----"),
  ]);
  let paid: DeliveryLicensePayment | null = payment;
  const issuer = new LicenseIssuer(stateDir, { licensePayment: async () => paid });
  const bundle = await readBundle(planFile, releaseKeyFile, payment.orderId, { licenseIssuer: issuer });
  expect(bundle.plan.licenseId).toBe((await issuer.issue(payment.orderId)).licenseId);

  const { publicIPv4: _fixtureIP, ...cloudPlan } = plan;
  await writeFile(planFile, JSON.stringify(cloudPlan));
  const cloud = { publicIPv4: "203.0.113.12", region: "cn", bucket: "sck", domain: "app.example" } as const;
  const cloudBundle = await readBundle(planFile, releaseKeyFile, payment.orderId, { cloud, licenseIssuer: issuer });
  expect(cloudBundle.plan).toMatchObject({
    publicIPv4: cloud.publicIPv4,
    region: cloud.region,
    licenseId: bundle.plan.licenseId,
    licenseFile: bundle.plan.licenseFile,
  });
  expect(cloudBundle.license).toBe(bundle.license);
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId, {
    cloud: { ...cloud, bucket: "another-order" }, licenseIssuer: issuer,
  })).rejects.toThrow("备份目标、域名或 CPU 架构与云开通计划不一致");
  paid = null;
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId, { cloud, licenseIssuer: issuer }))
    .rejects.toThrow("没有有效的许可付款");
  paid = payment;

  await writeFile(planFile, JSON.stringify({ ...plan, licenseFile: bundle.plan.licenseFile, licenseId: "another_order" }));
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId, { licenseIssuer: issuer })).rejects.toThrow("签发记录不一致");
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId)).rejects.toThrow("须通过交付服务核验付款");
  paid = null;
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId, { licenseIssuer: issuer })).rejects.toThrow("没有有效的许可付款");

  const installationId = installationIdForLicense(bundle.plan.licenseId);
  const stable = Buffer.from(JSON.stringify({
    ...JSON.parse(release.toString()), version: 2, installationId,
    oidc: { issuer: "https://oidc.example/t/" + installationId, clientId: installationId + "-web",
      audience: installationAudience(installationId) },
  }));
  await writeFile(planFile, JSON.stringify(plan));
  await writeFile(join(stateDir, "release.json"), JSON.stringify({
    payload: stable.toString("base64url"), signature: sign(null, stable, releaseKey.privateKey).toString("base64url"),
  }));
  let signs = 0;
  const licenseIssuer = { issue: async (id: string, expectedInstallationId?: string) => {
    signs++;
    return issuer.issue(id, expectedInstallationId);
  } };
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId, { licenseIssuer })).rejects.toThrow("需要交付服务");
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId, { licenseIssuer, checkInstallation: async () => {
    throw new Error("ma_hono 旧版");
  } })).rejects.toThrow("ma_hono 旧版");
  expect(signs).toBe(0);

  paid = { ...payment, environment: "production" };
  await expect(readBundle(planFile, releaseKeyFile, payment.orderId, {
    licenseIssuer, checkInstallation: async () => {},
  })).rejects.toThrow("安装编号与本订单不匹配");
  expect(await Bun.file(join(stateDir, "licenses", paidOrderLicenseId(paid), "2025-02-28.json")).exists()).toBe(false);
  paid = payment;
  const stableBundle = await readBundle(planFile, releaseKeyFile, payment.orderId, {
    licenseIssuer, checkInstallation: async r => { expect(r.installationId).toBe(installationId); },
  });
  expect(stableBundle.plan.licenseId).toBe(bundle.plan.licenseId);
  expect(stableBundle.release.oidc.audience).toBe(installationAudience(installationId));
});
