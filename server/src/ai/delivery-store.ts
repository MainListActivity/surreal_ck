import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { StringRecordId, type Surreal } from "surrealdb";
import type { AiDeliveryProof, ChatStreamEvent } from "@surreal-ck/shared";
import { isRetryableTxnError } from "../ai-allowance/service";
import { HttpError } from "../http-error";
import { ResearchDeliveryAuthorityError, type DeliveryAuthorityKind } from "./research-authority-log";

export type DoneEvent = Extract<ChatStreamEvent, { kind: "done" }>;
export type DeliveryRow = {
  run_id: string;
  nonce: string;
  request_hash: string;
  status: "running" | "suspended" | "complete" | "failed";
  envelope?: string;
  run_diagnostic?: { runId?: unknown; reason?: unknown };
};
export type DeliveryPayload = { event: DoneEvent; proofs: AiDeliveryProof[] };
type Session = Pick<Surreal, "query">;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const requestDigest = digest;

function first<T>(value: unknown): T | undefined {
  return Array.isArray(value) && Array.isArray(value[0]) ? value[0][0] as T | undefined : undefined;
}
/** 撤权/证据变化统一出口：recover 与 WS 补取按此 409 提示重新研究。 */
export function deniedDelivery(kind: DeliveryAuthorityKind = "envelope_invalid"): never { throw new ResearchDeliveryAuthorityError(kind); }

/** Caller session persists an authenticated ciphertext; no root business access or plaintext snapshot. */
export class ChatDeliveryStore {
  private readonly key: Buffer;
  constructor(hexKey: string) {
    if (!/^[a-fA-F0-9]{64}$/.test(hexKey)) throw new Error("AI_DELIVERY_KEY must be a 32-byte hex key");
    this.key = Buffer.from(hexKey, "hex");
  }
  async claim(session: Session, input: { requestKey: string; requestHash: string; legacyRequestHashes?: string[]; runId: string }): Promise<{ row: DeliveryRow; fresh: boolean }> {
    const nonce = crypto.randomUUID();
    let row: DeliveryRow | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        row = first<DeliveryRow>(await session.query(`INSERT INTO chat_delivery $content
      ON DUPLICATE KEY UPDATE request_key = $content.request_key RETURN AFTER;`, {
      content: { request_key: input.requestKey, request_hash: input.requestHash, run_id: input.runId, nonce, status: "running" },
    }));
        break;
      } catch (error) {
        if (!isRetryableTxnError(error) || attempt === 4) throw error;
      }
    }
    if (!row) throw new HttpError(403, "chat-run-forbidden", "当前身份不能启动研究");
    if (row.request_hash !== input.requestHash && !input.legacyRequestHashes?.includes(row.request_hash)) {
      throw new HttpError(409, "chat-idempotency-conflict", "重试必须使用原始问题与上下文");
    }
    return { row, fresh: row.nonce === nonce };
  }
  async find(session: Session, runId: string): Promise<DeliveryRow | undefined> {
    const row = first<DeliveryRow>(await session.query(`SELECT * FROM chat_delivery WHERE run_id = $runId
      AND owner_user = fn::current_user() AND (SELECT VALUE disabled_at FROM ONLY fn::current_user()) = NONE LIMIT 1;`, { runId }));
    return row;
  }
  async read(session: Session, runId: string): Promise<DeliveryRow> {
    const row = await this.find(session, runId);
    if (!row) throw new HttpError(403, "chat-run-forbidden", "当前身份不能读取该研究");
    return row;
  }
  private aad(db: string, subject: string, runId: string): Buffer { return Buffer.from(JSON.stringify([db, subject, runId])); }
  async save(session: Session, db: string, subject: string, payload: DeliveryPayload): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.aad(db, subject, payload.event.runId));
    const data = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
    const envelope = JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") });
    const row = first<DeliveryRow>(await session.query(`UPDATE chat_delivery SET status = "complete", envelope = $envelope
      WHERE run_id = $runId AND owner_user = fn::current_user() AND status INSIDE ["running", "suspended"] RETURN AFTER;`, { runId: payload.event.runId, envelope }));
    if (!row || row.envelope !== envelope) throw new Error("chat delivery persistence failed");
    // Read-back is required before billing succeeds.
    this.decrypt(await this.read(session, payload.event.runId), db, subject);
  }
  decrypt(row: DeliveryRow, db: string, subject: string): DeliveryPayload {
    try {
      const envelope = JSON.parse(row.envelope ?? "") as { v: number; iv: string; tag: string; data: string };
      if (envelope.v !== 1) return deniedDelivery();
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(envelope.iv, "base64"));
      decipher.setAAD(this.aad(db, subject, row.run_id));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const payload = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString()) as DeliveryPayload;
      if (payload.event.kind !== "done" || payload.event.runId !== row.run_id || !Array.isArray(payload.proofs)) return deniedDelivery();
      return payload;
    } catch { return deniedDelivery(); }
  }
  async status(session: Session, runId: string, status: "failed" | "suspended"): Promise<void> {
    await session.query(`UPDATE chat_delivery SET status = $status WHERE run_id = $runId
      AND owner_user = fn::current_user() AND status INSIDE ["running", "suspended"];`, { runId, status });
  }
  /**
   * PG-1 停滞防护：run 终态把脱敏操作诊断快照（in-flight + 已完成摘要）写到本行。
   * best-effort：调用方负责有界等待与失败兜底；内容只含阶段/工具名/参数键/稳定错误码，
   * 不含 SQL、变量值、行数据或凭证。
   */
  async recordRunDiagnostics(session: Session, runId: string, diagnostic: unknown): Promise<void> {
    await session.query(`UPDATE chat_delivery SET run_diagnostic = $diag WHERE run_id = $runId
      AND owner_user = fn::current_user();`, { runId, diag: diagnostic });
  }
}

/**
 * 平台证据复核回调：校验存储答案引用的平台内容在当前授权/许可下仍可交付。
 * 实现必须只读当前事实与快照、快速返回（recover/WS 补取是同步请求路径），不得发起 IdP 换票。
 */
export type DeliveryPlatformVerifier = (proofs: readonly AiDeliveryProof[]) => Promise<void>;

/** Re-verify caller RECORD session and all prompt evidence, including uncited material. */
export async function authorizeDelivery(session: Session, proofs: readonly AiDeliveryProof[], verifyPlatform?: DeliveryPlatformVerifier): Promise<void> {
  const current = await session.query(`RETURN fn::current_user() != NONE
    AND (SELECT VALUE disabled_at FROM ONLY fn::current_user()) = NONE
    AND (session::ac() != "admin" OR fn::current_user().is_admin = true);`);
  if (!Array.isArray(current) || current[0] !== true) return deniedDelivery("caller_inactive");
  const platformProofs = proofs.filter((proof) => proof.platform.length > 0 || proof.authorization.kind === "ready");
  if (platformProofs.length > 0) {
    if (!verifyPlatform) return deniedDelivery("platform_verifier_unavailable");
    await verifyPlatform(platformProofs);
  }
  for (const proof of proofs) {
    for (const item of proof.private) {
      const row = first<{ evidence?: Array<{ text?: string }> }>(await session.query("SELECT evidence FROM $resource;", { resource: new StringRecordId(item.resourceId) }));
      if (!row?.evidence?.some(e => typeof e.text === "string" && digest(e.text.trim()) === item.quoteSha256)) return deniedDelivery("private_evidence_changed");
    }
  }
}
