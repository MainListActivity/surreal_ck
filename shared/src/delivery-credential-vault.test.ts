import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptCredential } from "./delivery-credential-upload";
import { DeliveryCredentialVault } from "./delivery-credential-vault";

const orderId = `txn_${"a".repeat(26)}`;
const credentialId = "0b4d1c2e-7a5f-4c3b-9d8e-1f2a3b4c5d6e";
const roots: string[] = [];

async function vaultAt(now = Date.now) {
  const root = await mkdtemp(join(tmpdir(), "vault-test-"));
  roots.push(root);
  return { root, vault: new DeliveryCredentialVault(root, now) };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("浏览器端 age 密文只能由保管库私钥解密，私钥与密文文件权限为 0600", async () => {
  const { root, vault } = await vaultAt();
  const recipient = await vault.recipient(orderId, credentialId, new Date(Date.now() + 60_000).toISOString());
  expect(recipient).toStartWith("age1");
  const ciphertext = await encryptCredential(recipient, { secret: "plain-secret-value" });
  expect(new TextDecoder().decode(ciphertext)).not.toContain("plain-secret-value");
  expect(await vault.store(orderId, credentialId, ciphertext)).toBe(true);
  expect(await vault.store(orderId, credentialId, ciphertext)).toBe(false);
  expect(new TextDecoder().decode(await vault.decrypt(credentialId))).toContain("plain-secret-value");
  for (const file of await readdir(join(root, credentialId))) {
    expect((await stat(join(root, credentialId, file))).mode & 0o777).toBe(0o600);
  }
  expect((await stat(join(root, credentialId))).mode & 0o777).toBe(0o700);
  expect(await readFile(join(root, credentialId, "credential.age"), "utf8")).not.toContain("plain-secret-value");
});

test("拒绝非 age 格式、超长或订单不符的上传", async () => {
  const { vault } = await vaultAt();
  await vault.recipient(orderId, credentialId, new Date(Date.now() + 60_000).toISOString());
  expect(await vault.store(orderId, credentialId, new TextEncoder().encode("plaintext"))).toBe(false);
  expect(await vault.store(orderId, credentialId, new Uint8Array(17 * 1024))).toBe(false);
  expect(await vault.store(`txn_${"b".repeat(26)}`, credentialId, new TextEncoder().encode("age-encryption.org/v1\n"))).toBe(false);
});

test("控制面判定不再保留时擦除；控制面不可达时过期即擦除、未过期保留", async () => {
  let now = Date.now();
  const { root, vault } = await vaultAt(() => now);
  await vault.recipient(orderId, credentialId, new Date(now + 72 * 3_600_000).toISOString());
  const offline = { retainCredential: async () => { throw new Error("offline"); } };
  expect(await vault.sweep(offline)).toEqual([]);
  now += 72 * 3_600_000 + 1;
  expect(await vault.sweep(offline)).toEqual([credentialId]);
  expect(await readdir(root)).toEqual([]);

  await vault.recipient(orderId, credentialId, new Date(now + 60_000).toISOString());
  expect(await vault.sweep({ retainCredential: async () => true })).toEqual([]);
  expect(await vault.sweep({ retainCredential: async () => false })).toEqual([credentialId]);
});
