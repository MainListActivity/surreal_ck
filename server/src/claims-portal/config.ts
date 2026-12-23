import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { isPrivateClaimsTurnstileKey, isPrivateClaimsTurnstileSiteKey, PRIVATE_CLAIMS_TURNSTILE_DIR } from "@surreal-ck/shared/public-entry";
import { env, type ServerEnv } from "../env";

type PrivateTurnstileEnv = Pick<ServerEnv,
  "DEPLOYMENT_MODE" | "SELF_HOST_CLAIMS_TURNSTILE" | "SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME">;

function readTurnstileKey(path: string): string | undefined {
  let fd: number | undefined;
  try {
    // 只读、本地、常规文件，限制大小；缺失、不安全或格式无效时不输出文件内容/错误。
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 257) return;
    const buffer = Buffer.alloc(258);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > 257) return;
    const value = buffer.toString("utf8", 0, length).replace(/\n$/u, "");
    if (isPrivateClaimsTurnstileKey(value)) return value;
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 只接受显式开关及安装时从发布包得到的精确 FQDN。无需从请求获取域名。 */
export function getPrivateClaimsTurnstileConfig(source: PrivateTurnstileEnv = env, directory = PRIVATE_CLAIMS_TURNSTILE_DIR) {
  if (source.DEPLOYMENT_MODE !== "self-host" || source.SELF_HOST_CLAIMS_TURNSTILE !== "on") return;
  const hostname = source.SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME;
  if (!hostname || hostname.length > 253 || isIP(hostname)
    || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(hostname)) return;
  const siteKey = readTurnstileKey(join(directory, "sitekey"));
  const secret = readTurnstileKey(join(directory, "secret"));
  if (isPrivateClaimsTurnstileSiteKey(siteKey) && secret && siteKey !== secret) return { siteKey, hostname, secret };
}

export type ClaimsAttachmentConfig = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
};

/** pepper 至少 32 字符才视为已配置。 */
export function getClaimsPortalPepper(source: Pick<ServerEnv, "CLAIMS_PORTAL_TOKEN_PEPPER"> = env): string | null {
  const pepper = source.CLAIMS_PORTAL_TOKEN_PEPPER;
  return typeof pepper === "string" && pepper.length >= 32 ? pepper : null;
}

/** 五个附件键必须齐备；否则返回 null（fail-closed）。 */
export function getClaimsAttachmentConfig(
  source: Pick<
    ServerEnv,
    | "CLAIMS_ATTACHMENT_ACCOUNT_ID"
    | "CLAIMS_ATTACHMENT_ACCESS_KEY_ID"
    | "CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY"
    | "CLAIMS_ATTACHMENT_BUCKET"
    | "CLAIMS_ATTACHMENT_ENDPOINT"
  > = env,
): ClaimsAttachmentConfig | null {
  const accountId = source.CLAIMS_ATTACHMENT_ACCOUNT_ID;
  const accessKeyId = source.CLAIMS_ATTACHMENT_ACCESS_KEY_ID;
  const secretAccessKey = source.CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY;
  const bucket = source.CLAIMS_ATTACHMENT_BUCKET;
  const endpoint = source.CLAIMS_ATTACHMENT_ENDPOINT;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !endpoint) {
    return null;
  }
  return { accountId, accessKeyId, secretAccessKey, bucket, endpoint };
}
