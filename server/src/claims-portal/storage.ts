import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { S3Client } from "bun";
import { HttpError } from "../http-error";
import { MAX_ATTACHMENT_BYTES } from "./constants";
import type { ClaimsAttachmentConfig } from "./config";

/** 上传暂存盘最低可用空间（64 MiB）。 */
const UPLOAD_DISK_MIN_HEADROOM_BYTES = 64 * 1024 * 1024;

/** 上传所需 headroom：至少 64MB，或待写字节数的 2 倍。 */
export function requiredUploadHeadroomBytes(requiredBytes: number): number {
  return Math.max(UPLOAD_DISK_MIN_HEADROOM_BYTES, requiredBytes * 2);
}

/** os.tmpdir() 所在卷可用字节数（bavail * bsize）。 */
export async function getTmpDirAvailableBytes(): Promise<number> {
  const stats = await statfs(tmpdir());
  return Number(stats.bavail) * Number(stats.bsize);
}

/** 上游错误正文只用于识别已知容量错误。 */
function mapAttachmentStorageUploadError(status: number | null, detail = ""): HttpError {
  if (status === 507 || (status !== 413 && /quota ?exceeded|insufficient ?storage/i.test(detail))) {
    return new HttpError(507, "attachment-storage-full", "附件存储空间不足，请稍后重试");
  }
  if (status === 413 || /entity ?too ?large/i.test(detail)) {
    return new HttpError(413, "attachment-too-large", "单个附件不得超过 20MB");
  }
  return new HttpError(502, "attachment-upload-failed", "附件上传失败，请稍后重试");
}

export type PutObjectInput = {
  key: string;
  bytes: Uint8Array;
  contentType: string;
};

export type GetObjectResult = {
  body: Uint8Array;
  contentType: string;
  contentLength: number;
};

/** 附件对象存储：上传与受控读取。 */
export type ClaimsAttachmentStorage = {
  putObject: (input: PutObjectInput) => Promise<void>;
  getObject: (key: string) => Promise<GetObjectResult>;
};

async function putAttachment(
  url: string,
  input: PutObjectInput,
  headers: Record<string, string> = {},
): Promise<void> {
  const response = await fetch(url, {
    method: "PUT",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: { ...headers, "Content-Type": input.contentType },
    body: input.bytes,
  }).catch(() => { throw mapAttachmentStorageUploadError(null); });

  if (!response.ok) {
    const detail = response.status === 507 || response.status === 413
      ? ""
      : await response.text().catch(() => "");
    throw mapAttachmentStorageUploadError(response.status, detail);
  }
}

async function readObject(url: string, headers?: Record<string, string>): Promise<GetObjectResult> {
  const unavailable = () => new HttpError(502, "attachment-download-failed", "附件下载失败，请稍后重试");
  try {
    const response = await fetch(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) throw new HttpError(404, "attachment-object-missing", "附件文件已无法读取，请联系案件管理人");
      throw unavailable();
    }
    if (!response.body || Number(response.headers.get("content-length") ?? 0) > MAX_ATTACHMENT_BYTES) {
      await response.body?.cancel();
      throw unavailable();
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_ATTACHMENT_BYTES) { await reader.cancel(); throw unavailable(); }
        chunks.push(part.value);
      }
    } finally { reader.releaseLock(); }
    return { body: Buffer.concat(chunks, size), contentLength: size,
      contentType: response.headers.get("content-type") ?? "application/octet-stream" };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw unavailable();
  }
}

function encodeObjectKeyPath(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function sanitizeFileName(fileName: string): string {
  const base = fileName.replace(/[/\\]/g, "_").trim();
  return base.length > 0 ? base.slice(0, 200) : "attachment";
}

/** 对象键：claims/{workspaceDb}/{submissionId}/{attachmentId}/{filename} */
export function buildClaimsAttachmentKey(input: {
  workspaceDb: string;
  submissionId: string;
  attachmentId: string;
  fileName: string;
}): string {
  const submissionId = input.submissionId.includes(":")
    ? input.submissionId.split(":").slice(1).join(":")
    : input.submissionId;
  const attachmentId = input.attachmentId.includes(":")
    ? input.attachmentId.split(":").slice(1).join(":")
    : input.attachmentId;
  return [
    "claims",
    input.workspaceDb,
    submissionId,
    attachmentId,
    sanitizeFileName(input.fileName),
  ].join("/");
}

/**
 * Cloudflare REST Objects API（Bearer token）。
 * 触发条件：endpoint 含 api.cloudflare.com；secretAccessKey 为 API token。
 */
export function createCloudflareApiAttachmentStorage(
  config: ClaimsAttachmentConfig,
): ClaimsAttachmentStorage {
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/r2/buckets/${encodeURIComponent(config.bucket)}/objects`;

  async function putObject(input: PutObjectInput): Promise<void> {
    const url = `${base}/${encodeObjectKeyPath(input.key)}`;
    await putAttachment(url, input, { Authorization: `Bearer ${config.secretAccessKey}` });
  }

  async function getObject(key: string): Promise<GetObjectResult> {
    const url = `${base}/${encodeObjectKeyPath(key)}`;
    return readObject(url, { Authorization: `Bearer ${config.secretAccessKey}` });
  }

  return { putObject, getObject };
}

/** S3 兼容（R2 endpoint + Access Key）。 */
export function createS3AttachmentStorage(config: ClaimsAttachmentConfig): ClaimsAttachmentStorage {
  const client = new S3Client({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    bucket: config.bucket,
    endpoint: config.endpoint,
  });

  async function putObject(input: PutObjectInput): Promise<void> {
    // Bun S3Client.write 的错误没有 HTTP 状态。使用签名 PUT 读取 507/413。
    let url: string;
    try {
      url = client.presign(input.key, { method: "PUT", expiresIn: 900 });
    } catch {
      throw mapAttachmentStorageUploadError(null);
    }
    await putAttachment(url, input);
  }

  async function getObject(key: string): Promise<GetObjectResult> {
    try {
      return await readObject(client.presign(key, { method: "GET", expiresIn: 120 }));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "attachment-download-failed", "附件下载失败，请稍后重试");
    }
  }

  return { putObject, getObject };
}

/** endpoint 含 api.cloudflare.com → CF REST；否则 S3 兼容。 */
export function createAttachmentStorage(config: ClaimsAttachmentConfig): ClaimsAttachmentStorage {
  if (config.endpoint.includes("api.cloudflare.com")) {
    return createCloudflareApiAttachmentStorage(config);
  }
  return createS3AttachmentStorage(config);
}
