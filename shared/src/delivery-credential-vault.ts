import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Decrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import { AGE_HEADER, DELIVERY_MAX_CIPHERTEXT_BYTES, deliveryId, paddleTransactionId } from "./delivery-order";

export type VaultControl = { retainCredential(orderId: string, credentialId: string): Promise<boolean> };
type Meta = { orderId: string; credentialId: string; deadline: string };

const IDENTITY = "identity.age-key";
const CIPHERTEXT = "credential.age";
const META = "meta.json";

async function writeExclusive(path: string, data: string | Uint8Array): Promise<boolean> {
  const temporary = path + "." + randomUUID();
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function shred(path: string): Promise<void> {
  const size = await stat(path).then((entry) => entry.size, () => undefined);
  if (size === undefined) return;
  const handle = await open(path, "r+");
  try {
    await handle.write(new Uint8Array(size), 0, size, 0);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rm(path, { force: true });
}

/**
 * 交付服务私有的凭证保管库。每份凭证一把 age X25519 私钥，私钥与密文只落在交付服务主机的 0700 目录，
 * 主应用、数据库和日志都拿不到；72 小时未确认或订单结束后由 sweep 覆写并删除。
 */
export class DeliveryCredentialVault {
  constructor(private readonly root: string, private readonly now: () => number = Date.now) {}

  private dir(credentialId: string): string {
    return join(this.root, deliveryId.parse(credentialId));
  }

  /** 为一次上传生成（或复用）本凭证的 X25519 收件人公钥，浏览器用它加密。 */
  async recipient(orderId: string, credentialId: string, deadline: string): Promise<string> {
    paddleTransactionId.parse(orderId);
    const dir = this.dir(credentialId);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeExclusive(join(dir, META), JSON.stringify({ orderId, credentialId, deadline } satisfies Meta));
    const meta = await this.meta(credentialId);
    if (meta?.orderId !== orderId) throw new Error("凭证不属于该交付订单");
    await writeExclusive(join(dir, IDENTITY), await generateX25519Identity());
    return identityToRecipient(await readFile(join(dir, IDENTITY), "utf8"));
  }

  /** 保存浏览器提交的 age 密文；同一凭证只接受一次，不是 age 格式或超长的直接拒绝。 */
  async store(orderId: string, credentialId: string, ciphertext: Uint8Array): Promise<boolean> {
    if (ciphertext.byteLength > DELIVERY_MAX_CIPHERTEXT_BYTES
      || new TextDecoder().decode(ciphertext.subarray(0, AGE_HEADER.length)) !== AGE_HEADER) return false;
    const meta = await this.meta(credentialId);
    if (meta?.orderId !== orderId || !(Date.parse(meta.deadline) > this.now())) return false;
    try {
      const decrypter = new Decrypter();
      decrypter.addIdentity(await readFile(join(this.dir(credentialId), IDENTITY), "utf8"));
      const plaintext = await decrypter.decrypt(ciphertext);
      plaintext.fill(0);
    } catch {
      return false;
    }
    return writeExclusive(join(this.dir(credentialId), CIPHERTEXT), ciphertext);
  }

  /** 仅在交付服务进程内存中解密，供云适配器使用。 */
  async decrypt(credentialId: string): Promise<Uint8Array> {
    const dir = this.dir(credentialId);
    const decrypter = new Decrypter();
    decrypter.addIdentity(await readFile(join(dir, IDENTITY), "utf8"));
    return decrypter.decrypt(new Uint8Array(await readFile(join(dir, CIPHERTEXT))));
  }

  async erase(credentialId: string): Promise<void> {
    const dir = this.dir(credentialId);
    const entries = await readdir(dir).catch(() => []);
    for (const file of entries.filter(name => name.startsWith(IDENTITY))) await shred(join(dir, file));
    await rm(dir, { recursive: true, force: true });
  }

  async list(): Promise<string[]> {
    const entries = await readdir(this.root).catch(() => []);
    return entries.filter((entry) => deliveryId.safeParse(entry).success);
  }

  /**
   * 向订单控制面确认每份凭证是否仍需保留，不需要的立即擦除。控制面不可达时，
   * 只要已过 72 小时期限就按未确认处理并擦除，宁可让客户重新提交也不长期保留。
   */
  async sweep(control: VaultControl, stop?: AbortSignal): Promise<string[]> {
    const erased: string[] = [];
    for (const credentialId of await this.list()) {
      if (stop?.aborted) break;
      const meta = await this.meta(credentialId);
      if (!meta) {
        const age = await stat(this.dir(credentialId)).then(info => this.now() - info.mtimeMs, () => 0);
        if (age < 60_000) continue;
      }
      const expired = !meta || Date.parse(meta.deadline) <= this.now();
      const retain = meta ? await control.retainCredential(meta.orderId, credentialId).catch(() => !expired) : false;
      if (retain) continue;
      await this.erase(credentialId);
      erased.push(credentialId);
    }
    return erased;
  }

  private async meta(credentialId: string): Promise<Meta | undefined> {
    const raw = await readFile(join(this.dir(credentialId), META), "utf8").catch(() => undefined);
    return raw ? JSON.parse(raw) as Meta : undefined;
  }
}
