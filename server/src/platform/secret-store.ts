import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { RecordId, StringRecordId } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { toIsoDateTimeString } from "../db/surreal-values";

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

type Row = Record<string, unknown>;

const rows = (v: unknown): Row[] => {
  if (!Array.isArray(v)) return [];
  const first = v[0];
  if (Array.isArray(first)) return first as Row[];
  return first !== null && typeof first === "object" ? [first as Row] : [];
};

export class PlatformSecretError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PlatformSecretError";
  }
}

export type PlatformSecretValue = Readonly<{
  name: string;
  value: string;
  updatedAt: string | null;
  updatedBy: string;
}>;

export type PlatformSecretMeta = Readonly<{
  name: string;
  purpose: string | null;
  updatedAt: string | null;
  updatedBy: string;
}>;

/**
 * 平台密封密钥仓：运行时密文存 _system.platform_secret（PERMISSIONS NONE，仅 root
 * 维护会话可写），明文在库内任何地方都不落盘。AES-256-GCM 封套与
 * ChatDeliveryStore 同一约定（v/iv/tag/data），AAD 绑定 secret name，防止
 * 跨槽位替换密文。解封密钥只存在于 server 进程环境 PLATFORM_SECRET_KEY，
 * 不进入库、日志或响应。
 *
 * 写入路径 UPSERT 既有行并写 platform_secret_event 审计锚点；审计只记
 * actor 与元数据，不记明文与密文差异。
 */
export class PlatformSecretStore {
  private readonly key: Buffer;

  constructor(
    hexKey: string,
    private readonly session: (database: string, namespace?: string) => Promise<Queryable> = getRootDatabaseSession,
    private readonly database = "_system",
  ) {
    if (!/^[a-fA-F0-9]{64}$/.test(hexKey)) {
      throw new Error("PLATFORM_SECRET_KEY must be a 32-byte hex key");
    }
    this.key = Buffer.from(hexKey, "hex");
  }

  private seal(name: string, plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(`platform-secret:${name}`));
    const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return JSON.stringify({
      v: 1,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    });
  }

  private open(name: string, envelope: string): string {
    try {
      const parsed = JSON.parse(envelope) as { v?: number; alg?: string; iv?: string; tag?: string; data?: string };
      if (parsed.v !== 1 || parsed.alg !== "aes-256-gcm"
        || typeof parsed.iv !== "string" || typeof parsed.tag !== "string" || typeof parsed.data !== "string") {
        throw new Error("malformed envelope");
      }
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(parsed.iv, "base64"));
      decipher.setAAD(Buffer.from(`platform-secret:${name}`));
      decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(parsed.data, "base64")), decipher.final()]).toString("utf8");
    } catch (error) {
      if (error instanceof PlatformSecretError) throw error;
      throw new PlatformSecretError(
        "secret-unseal-failed",
        `密封密钥 ${name} 解封失败：密钥不匹配或密文损坏`,
      );
    }
  }

  /** 读取并解封；行不存在返回 null，解封失败抛 PlatformSecretError（fail closed）。 */
  async get(name: string): Promise<PlatformSecretValue | null> {
    const db = await this.session(this.database);
    const found = rows(await db.query(
      "SELECT envelope, updated_by, updated_at FROM ONLY $id;",
      { id: new StringRecordId(`platform_secret:${name}`) },
    ))[0];
    if (!found || typeof found.envelope !== "string") return null;
    return {
      name,
      value: this.open(name, found.envelope),
      updatedAt: toIsoDateTimeString(found.updated_at),
      updatedBy: typeof found.updated_by === "string" ? found.updated_by : "unknown",
    };
  }

  /** 只读元数据（status 端点用）：不解封、不接触明文。 */
  async describe(name: string): Promise<PlatformSecretMeta | null> {
    const db = await this.session(this.database);
    const found = rows(await db.query(
      "SELECT name, purpose, updated_by, updated_at FROM ONLY $id;",
      { id: new StringRecordId(`platform_secret:${name}`) },
    ))[0];
    if (!found || typeof found.name !== "string") return null;
    return {
      name: found.name,
      purpose: typeof found.purpose === "string" ? found.purpose : null,
      updatedAt: toIsoDateTimeString(found.updated_at),
      updatedBy: typeof found.updated_by === "string" ? found.updated_by : "unknown",
    };
  }

  /**
   * 写入/轮换：密文行、审计事件及真实回读处在同一事务。
   * 使用本次确已提交的回读结果解封自检，不把后续并发写入误判成本次失败。
   */
  async put(name: string, plaintext: string, input: {
    actor: string;
    purpose?: string;
    action?: "rotate" | "seed";
    source?: string;
    detail?: Record<string, unknown>;
  }): Promise<PlatformSecretMeta> {
    const envelope = this.seal(name, plaintext);
    // 只在数据库确认本次事务已回滚时重做；同一逻辑请求的审计记录标识保持稳定。
    const eventId = new RecordId("platform_secret_event", randomUUID());
    let results: unknown;
    try {
      results = await retryAtomicConflict(async () => {
        const db = await this.session(this.database);
        return await db.query(
          `BEGIN TRANSACTION;
          UPSERT ONLY $id SET
            name = $name, envelope = $envelope, purpose = $purpose ?? NONE,
            updated_by = $actor, updated_at = time::now() RETURN NONE;
          CREATE ONLY $eventId CONTENT {
            secret_name: $name, action: $action, actor_subject: $actor,
            source: $source, detail: $detail ?? NONE, occurred_at: time::now()
          } RETURN NONE;
          LET $record = (SELECT name, envelope, purpose, updated_by, updated_at FROM ONLY $id);
          LET $audit = (SELECT id, secret_name, action, actor_subject, source, detail FROM ONLY $eventId);
          IF $record = NONE OR $record.name != $name OR $record.envelope != $envelope
            OR $record.purpose != ($purpose ?? NONE) OR $record.updated_by != $actor
            OR $audit = NONE OR $audit.secret_name != $name OR $audit.action != $action
            OR $audit.actor_subject != $actor OR $audit.source != $source
            OR $audit.detail != ($detail ?? NONE) {
            THROW "platform configuration write could not be confirmed";
          };
          RETURN { configurationWrite: $record, auditId: $audit.id };
          COMMIT TRANSACTION;`,
          {
            id: new StringRecordId(`platform_secret:${name}`),
            eventId,
            name,
            envelope,
            purpose: input.purpose ?? null,
            actor: input.actor,
            action: input.action ?? "rotate",
            source: input.source ?? "ops_api",
            detail: input.detail ?? null,
          },
        );
      }, undefined, 4);
    } catch (error) {
      // 提交结果未知不自动重放，响应不包含数据库原始详情或封套。
      throw new PlatformSecretError("secret-write-failed", "平台配置写入结果未能确认", { cause: error });
    }
    const receipt = Array.isArray(results) ? results.find(row =>
      row !== null && typeof row === "object" && Object.hasOwn(row, "configurationWrite"),
    ) as {configurationWrite?: Row; auditId?: unknown} | undefined : undefined;
    const persisted = receipt?.configurationWrite;
    const updatedAt = toIsoDateTimeString(persisted?.updated_at);
    if (!persisted || persisted.name !== name || typeof persisted.envelope !== "string"
      || persisted.envelope !== envelope || persisted.updated_by !== input.actor || !updatedAt
      || (persisted.purpose ?? null) !== (input.purpose ?? null)
      || String(receipt?.auditId) !== String(eventId)
      || this.open(name, persisted.envelope) !== plaintext) {
      throw new PlatformSecretError("secret-write-verify-failed", "平台配置写后校验失败");
    }
    return {
      name,
      purpose: typeof persisted.purpose === "string" ? persisted.purpose : null,
      updatedAt,
      updatedBy: persisted.updated_by,
    };
  }
}

/** 由环境装配；缺少 PLATFORM_SECRET_KEY 时返回 null，调用方据此降级/拒绝轮换。 */
export function createPlatformSecretStore(hexKey: string | undefined): PlatformSecretStore | null {
  return hexKey ? new PlatformSecretStore(hexKey) : null;
}
