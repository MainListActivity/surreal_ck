import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { utcCalendarYearAfter } from "@surreal-ck/shared/billing-date";
import { deliveryLicenseId, paddleTransactionId, type DeliveryLicensePayment } from "@surreal-ck/shared/delivery-order";
import { createDeliveryControlClient, type DeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import { selfHostedLicense, type SelfHostedEnvelope } from "@surreal-ck/shared/self-host-license";
import { assertInstallationLicense, paidOrderLicenseId } from "./installation-identity";
import { DeliveryError } from "./ssh";

const signingKeyFile = "license-signing-key.pem";
const dateSchema = selfHostedLicense.shape.updates_until;

export type IssuedLicense = { licenseId: string; updatesUntil: string; licenseFile: string };

function privateMode(info: Stats, mode: number): boolean {
  return info.uid === process.getuid?.() && (info.mode & 0o7777) === mode;
}

function assertPrivateDirectoryInfo(info: Stats | undefined): void {
  if (!info?.isDirectory() || !privateMode(info, 0o700)) {
    throw new DeliveryError("许可证签发目录须存在、由交付服务用户持有且权限为 0700。");
  }
}

async function assertPrivateDirectory(path: string): Promise<void> {
  assertPrivateDirectoryInfo(await lstat(path).catch(() => undefined));
}

function assertPrivateLicenseFile(info: Stats | undefined): void {
  if (!info?.isFile() || !privateMode(info, 0o600)) {
    throw new DeliveryError("订单许可证文件须由交付服务用户持有且权限为 0600。");
  }
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

async function makePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(path);
}

async function loadSigningKey(stateDir: string): Promise<KeyObject> {
  await assertPrivateDirectory(stateDir);
  try {
    const file = await open(join(stateDir, signingKeyFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || !privateMode(info, 0o600)) throw new Error();
      const pem = await file.readFile();
      try {
        const key = createPrivateKey(pem);
        if (key.asymmetricKeyType !== "ed25519") throw new Error();
        return key;
      } finally {
        pem.fill(0);
      }
    } finally {
      await file.close();
    }
  } catch {
    throw new DeliveryError("许可证签发需要有效的 Ed25519 私钥文件，由交付服务用户持有且权限为 0600。");
  }
}

/** 完整写入后才发布文件，同一版本的并发写入只保留一份。 */
async function publishPrivateFile(path: string, contents: string): Promise<boolean> {
  const scratch = await mkdtemp(join(dirname(path), ".license-"));
  try {
    const staging = join(scratch, "staging");
    const file = await open(staging, "wx", 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(staging, path);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
      throw error;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function generateLicenseKey(stateDir: string): Promise<string> {
  await makePrivateDirectory(stateDir);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  if (!await publishPrivateFile(join(stateDir, signingKeyFile), privateKey.export({ type: "pkcs8", format: "pem" }))) {
    throw new DeliveryError("许可证签发私钥已存在。轮换时请在独立私有目录生成新密钥。");
  }
  return publicKey.export({ type: "spki", format: "pem" });
}

async function latestLicenseDate(directory: string): Promise<string | undefined> {
  return (await readdir(directory))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -5))
    .filter((date) => dateSchema.safeParse(date).success)
    .sort().at(-1);
}

export class LicenseIssuer {
  constructor(private readonly stateDir: string, private readonly control: Pick<DeliveryControlClient, "licensePayment">) {}

  issue(orderId: string, expectedInstallationId?: string): Promise<IssuedLicense> {
    return this.issueOrRenew(orderId, undefined, expectedInstallationId);
  }

  /** 由核验续费收款的交付服务调用，调用方提供已批准的升级截止日。 */
  renew(orderId: string, updatesUntil: string): Promise<IssuedLicense> {
    return this.issueOrRenew(orderId, dateSchema.parse(updatesUntil));
  }

  private async paidOrder(orderId: string): Promise<DeliveryLicensePayment> {
    const payment = await this.control.licensePayment(orderId).catch(() => {
      throw new DeliveryError("无法通过订单控制面核验许可证付款。");
    });
    if (!payment || payment.orderId !== orderId) throw new DeliveryError("交付订单没有有效的许可付款。");
    return payment;
  }

  private async issueOrRenew(orderId: string, renewalDate?: string, expectedInstallationId?: string): Promise<IssuedLicense> {
    if (!paddleTransactionId.safeParse(orderId).success) throw new DeliveryError("许可证需要有效的 Paddle 交付订单 ID。");
    const payment = await this.paidOrder(orderId);
    const licenseId = paidOrderLicenseId(payment);
    assertInstallationLicense(licenseId, expectedInstallationId);
    const stateDir = resolve(this.stateDir);
    const key = await loadSigningKey(stateDir);
    const firstDate = dateSchema.parse(utcCalendarYearAfter(new Date(payment.paidAt)).toISOString().slice(0, 10));
    const licenses = join(stateDir, "licenses");
    const directory = join(licenses, licenseId);
    await makePrivateDirectory(licenses);
    await makePrivateDirectory(directory);

    const current = await latestLicenseDate(directory);
    if (renewalDate && (!current || renewalDate <= firstDate || renewalDate < current)) {
      throw new DeliveryError("续费需要已签发的许可证，且升级截止日须延长当前许可。");
    }
    const updatesUntil = renewalDate ?? current ?? firstDate;
    if (!current || updatesUntil > current) {
      // 新签名紧贴付款复查，避免在读取本地状态期间已退款的订单继续签发。
      const confirmed = await this.paidOrder(orderId);
      if (confirmed.environment !== payment.environment || confirmed.licensee !== payment.licensee || confirmed.paidAt !== payment.paidAt) {
        throw new DeliveryError("许可付款事实已变更，请重新核验订单。");
      }
      const license = selfHostedLicense.parse({ licensee: payment.licensee, license_id: licenseId, updates_until: updatesUntil });
      const payload = Buffer.from(JSON.stringify(license));
      const signed: SelfHostedEnvelope = {
        payload: payload.toString("base64url"),
        signature: sign(null, payload, key).toString("base64url"),
      };
      await publishPrivateFile(join(directory, `${updatesUntil}.json`), `${JSON.stringify(signed)}\n`);
    }
    // 各版本按截止日独立落盘，并发续费不会覆盖其他版本。
    const newest = await latestLicenseDate(directory);
    if (!newest) throw new DeliveryError("找不到已签发的许可证文件。");
    const licenseFile = join(directory, `${newest}.json`);
    assertPrivateLicenseFile(await statIfPresent(licenseFile));
    return { licenseId, updatesUntil: newest, licenseFile };
  }
}

/** 签发后回执丢失时，已原子发布的同一版本仍可确认入账。 */
async function publishedRenewal(stateDir: string, licenseId: string, updatesUntil: string): Promise<boolean> {
  const state = resolve(stateDir);
  const licenses = join(state, "licenses");
  const directory = join(licenses, deliveryLicenseId.parse(licenseId));
  for (const path of [state, licenses, directory]) {
    const info = await statIfPresent(path);
    if (!info) return false;
    assertPrivateDirectoryInfo(info);
  }
  const info = await statIfPresent(join(directory, `${dateSchema.parse(updatesUntil)}.json`));
  if (!info) return false;
  assertPrivateLicenseFile(info);
  return true;
}

export function createLicenseRenewalWorker(
  stateDir: string, control: Pick<DeliveryControlClient, "claimLicenseRenewal" | "licensePayment" | "finishLicenseRenewal">,
) {
  return async () => {
    const job = await control.claimLicenseRenewal();
    if (!job) return;
    const { orderId, licenseId, ...renewal } = job;
    let refused = false;
    if (!await publishedRenewal(stateDir, licenseId, renewal.updatesUntil)) {
      const issuer = new LicenseIssuer(stateDir, {
        async licensePayment(id) {
          const paid = await control.licensePayment(id, renewal);
          refused = !paid;
          return paid;
        },
      });
      try {
        const issued = await issuer.renew(orderId, renewal.updatesUntil);
        if (issued.licenseId !== licenseId || issued.updatesUntil !== renewal.updatesUntil) {
          throw new DeliveryError("续费签发结果与已核验的续费版本不一致。");
        }
      } catch (error) {
        if (!refused) throw error;
      }
    }
    if (!await control.finishLicenseRenewal(renewal, !refused)) {
      throw new DeliveryError("交付控制面未确认许可证续费结果。");
    }
  };
}

export function configuredDeliveryControl(): DeliveryControlClient {
  const { DELIVERY_CONTROL_URL: baseUrl, DELIVERY_CONTROL_TOKEN: token } = process.env;
  if (!baseUrl || !token || !URL.canParse(baseUrl)) {
    throw new DeliveryError("请配置交付服务的 DELIVERY_CONTROL_URL 和 DELIVERY_CONTROL_TOKEN。");
  }
  const url = new URL(baseUrl);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !loopback)) {
    throw new DeliveryError("订单控制面须使用 HTTPS 或本机回环地址。");
  }
  return createDeliveryControlClient({ baseUrl, token });
}

export function configuredLicenseIssuer(stateDir: string): LicenseIssuer {
  return new LicenseIssuer(stateDir, configuredDeliveryControl());
}
