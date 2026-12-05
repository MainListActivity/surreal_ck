import { createCipheriv, createDecipheriv, generateKeyPairSync, createPrivateKey, randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { orderPublicKey } from "../agent";
import { apiFailure } from "./types";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) apiFailure();
  return path;
}

export async function atomicFile(path: string, data: string | Uint8Array) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx", flush: true });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readPrivate(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) apiFailure();
    return await readFile(path);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

async function dataKey(path: string) {
  const present = await readPrivate(path);
  if (present) {
    if (present.byteLength !== 32) apiFailure();
    return present;
  }
  const key = randomBytes(32);
  try {
    await writeFile(path, key, { flag: "wx", mode: 0o600, flush: true });
    return key;
  } catch (error) {
    key.fill(0);
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return await readPrivate(path) ?? apiFailure();
    throw error;
  }
}

export class CloudOrderFiles {
  private readonly dir: string;
  constructor(readonly root: string, readonly orderId: string) {
    this.dir = resolve(root, "orders", paddleTransactionId.parse(orderId));
  }

  async directory() {
    await privateDirectory(resolve(this.root));
    await privateDirectory(resolve(this.root, "orders"));
    return privateDirectory(this.dir);
  }

  async tofuKey(): Promise<string> {
    const key = await dataKey(join(await this.directory(), "tofu.key"));
    try {
      return key.toString("base64");
    } finally {
      key.fill(0);
    }
  }

  async sshKey(): Promise<{ privateKey: KeyObject; publicKey: string }> {
    const dir = await this.directory();
    const path = join(dir, "ssh-key.enc");
    const stored = await readPrivate(path);
    const keyPath = join(dir, "ssh.key");
    const key = stored ? await readPrivate(keyPath) ?? apiFailure() : await dataKey(keyPath);
    const aad = Buffer.from("cloud-ssh:" + this.orderId);
    try {
      if (stored) {
        const cipher = createDecipheriv("aes-256-gcm", key, stored.subarray(0, 12));
        cipher.setAAD(aad);
        cipher.setAuthTag(stored.subarray(12, 28));
        const pkcs8 = Buffer.concat([cipher.update(stored.subarray(28)), cipher.final()]);
        try {
          const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
          return { privateKey, publicKey: orderPublicKey(privateKey, this.orderId) };
        } finally {
          pkcs8.fill(0);
        }
      }
      const { privateKey } = generateKeyPairSync("ed25519");
      const publicKey = orderPublicKey(privateKey, this.orderId);
      const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad);
      try {
        const payload = Buffer.concat([cipher.update(pkcs8), cipher.final()]);
        await atomicFile(path, Buffer.concat([nonce, cipher.getAuthTag(), payload]));
        await atomicFile(join(dir, "id_ed25519.pub"), publicKey + "\n");
        return { privateKey, publicKey };
      } finally {
        pkcs8.fill(0);
      }
    } finally {
      key.fill(0);
    }
  }

  async eraseSsh() {
    // 先移除数据密钥，任何剩余密文都无法继续解密。
    for (const name of ["ssh.key", "ssh-key.enc"]) await rm(join(this.dir, name), { force: true });
  }
}
