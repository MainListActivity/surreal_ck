import { createHash } from "node:crypto";
import { StringRecordId } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { HttpError } from "../http-error";
import { buildClaimsAttachmentKey, type ClaimsAttachmentStorage } from "./storage";
import type { ClaimsQueryable } from "./service";

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
function rows<T>(result: unknown): T[] {
  return Array.isArray(result) && Array.isArray(result[0]) ? result[0] as T[] : [];
}
type Intent = {
  paper_addition_actor?: string; paper_addition?: unknown; paper_ready_at?: unknown;
  writer?: string; id: unknown; attachment_id: unknown; submission_id: unknown; state: "pending" | "retry" | "ready";
  storage_key: string; file_name: string; attachment_type: string; content_type: string; byte_size: number; sha256: string;
};
type Meta = { attachmentType: string; contentType: string; fileName: string; byteSize: number };
type Row = Record<string, unknown>;
const incomplete = () => new HttpError(503, "claims-upload-incomplete", "上传未完成，请重试");

async function publish(db: ClaimsQueryable, intent: Intent): Promise<Row> {
  const args = { intent: intent.id, attachment: intent.attachment_id };
  // Until the administrator confirms the supplement, even file names stay in the private ledger.
  // The addition event promotes every selected file atomically alongside its version.
  if (intent.paper_addition_actor) {
    const [staged] = rows<Intent>(await retryAtomicConflict(() => db.query(`UPDATE $intent SET
      state="ready", paper_ready_at=paper_ready_at ?? time::now(), next_check=NONE, writer=NONE, write_until=NONE
      WHERE attachment_id=$attachment AND paper_addition_actor=$actor RETURN AFTER; /* redact */`,
      {...args, actor:intent.paper_addition_actor})));
    if (!staged || staged.paper_addition) throw new HttpError(409,"paper-conflict","附件已登记，请核对补件历史");
    return {...staged, id:staged.attachment_id, uploaded_at:staged.paper_ready_at};
  }
  // Both records commit or neither does. In particular a concurrent reader never
  // sees a ready intention before the exact record used by the manager exists.
  await retryAtomicConflict(() => db.query(`BEGIN TRANSACTION;
    LET $i = SELECT * FROM ONLY $intent;
    IF $i = NONE OR $i.attachment_id != $attachment { THROW "claims-upload-intent-mismatch"; };
    IF $i.state != "ready" {
      CREATE $attachment SET submission_id = $i.submission_id, attachment_type = $i.attachment_type,
        file_name = $i.file_name, content_type = $i.content_type, byte_size = $i.byte_size,
        storage_key = $i.storage_key, uploaded_at = time::now(), created_at = time::now();
      UPDATE $intent SET state = "ready", next_check = NONE, writer = NONE, write_until = NONE;
    };
    COMMIT TRANSACTION; /* redact */`, args)).catch(() => { /* ambiguous commit: re-read below */ });
  const [row] = rows<Row>(await db.query("SELECT * FROM $attachment; /* redact */", args));
  if (!row?.id || String(row.submission_id) !== String(intent.submission_id) ||
      row.storage_key !== intent.storage_key || row.byte_size !== intent.byte_size) throw incomplete();
  return row;
}

async function inspect(storage: ClaimsAttachmentStorage, i: Intent): Promise<"match" | "missing" | "unknown"> {
  try {
    const o = await storage.getObject(i.storage_key);
    return o.contentLength === i.byte_size && sha256(o.body) === i.sha256 ? "match" : "unknown";
  } catch (e) {
    return e instanceof HttpError && e.code === "attachment-object-missing" && e.status === 404 ? "missing" : "unknown";
  }
}

export async function uploadRegistered(db: ClaimsQueryable, storage: ClaimsAttachmentStorage, workspaceDb: string,
  submissionId: string, key: string | undefined, meta: Meta, bytes: Uint8Array, locked = false, paperActor?: string, additionActor?: string): Promise<Row> {
  const digest = sha256(bytes);
  // Old clients which did not send a key still retry deterministically.
  const clientKey = key ?? sha256(JSON.stringify([meta.attachmentType, meta.fileName, meta.contentType, digest]));
  if (!/^[a-f0-9]{64}$/.test(clientKey)) throw new HttpError(400, "claims-upload-invalid-key", "附件请求标识无效");
  const id = "u_" + sha256(JSON.stringify(additionActor
    ? [workspaceDb, submissionId, clientKey, "paper-addition", additionActor] : [workspaceDb, submissionId, clientKey]));
  const args = {
    intent: new StringRecordId("claim_upload_intent:" + id), attachment: new StringRecordId("claim_attachment:" + id),
    submission: new StringRecordId(submissionId), digest, writer: crypto.randomUUID(), paperActor, additionActor, ...meta,
    storageKey: buildClaimsAttachmentKey({ workspaceDb, submissionId, attachmentId: id, fileName: meta.fileName }),
  };
  // Create-once: a retry cannot change object identity, metadata or expected bytes.
  // A non-existent migration/table must not silently create a schemaless private ledger.
  // Production strict schema mode is not required: positively verify the schema before first write.
  const info = await db.query("INFO FOR TABLE claim_upload_intent;");
  if (!Array.isArray(info) || !info[0]?.fields?.sha256 || !info[0]?.fields?.writer
      || !info[0]?.fields?.write_until || !info[0]?.indexes?.claims_upload_due) throw incomplete();
  if (additionActor && !info[0]?.fields?.paper_addition_actor) throw incomplete();
  let [i] = rows<Intent>(await db.query("SELECT * FROM $intent; /* redact */", { intent: args.intent }));
  if (!i) {
    if (locked) throw new HttpError(409, "claims-submission-locked", "该申报已结案，无法再上传附件");
    await retryAtomicConflict(() => db.query(`BEGIN TRANSACTION;
      LET $open = SELECT id FROM $submission WHERE ${additionActor
        ? 'paper_actor != NONE AND status != "draft" AND roster_id.identity_code=identity_code AND roster_id.transfer_identity_pending!=true'
        : 'status != "closed" AND (portal_stage ?? "") != "final"'};
      IF array::len($open) != 1 { THROW "claims-submission-locked"; };
      CREATE $intent SET submission_id = $submission, attachment_id = $attachment,
      ${paperActor ? "paper_actor = $paperActor," : ""}
      ${additionActor ? "paper_addition_actor = $additionActor," : ""}
      attachment_type = $attachmentType, file_name = $fileName, content_type = $contentType, byte_size = $byteSize,
      sha256 = $digest, storage_key = $storageKey, state = "pending", writer = $writer, write_until = time::now() + 150s, next_check = time::now() + 5m; COMMIT TRANSACTION; /* redact */`, args))
      .catch(() => { /* competing request/ACK loss: require corroborating row */ });
    [i] = rows<Intent>(await db.query("SELECT * FROM $intent; /* redact */", { intent: args.intent }));
  }
  if (!i) throw incomplete();
  if (i.sha256 !== digest || i.attachment_type !== meta.attachmentType || i.file_name !== meta.fileName ||
      i.byte_size !== meta.byteSize || i.content_type !== meta.contentType || String(i.submission_id) !== submissionId ||
      String(i.attachment_id) !== String(args.attachment) || i.storage_key !== args.storageKey) {
    throw new HttpError(409, "claims-upload-key-conflict", "附件与原上传请求不一致");
  }
  if (i.state !== "ready") {
    if (i.writer !== args.writer) {
      // Another request may already have completed its PUT but lost the ACK.
      // Never overwrite an unreadable or hash-mismatched object.
      const observed = await inspect(storage, i);
      if (observed === "match") return publish(db, i);
      if (locked) throw new HttpError(409, "claims-submission-locked", "该申报已结案，无法再上传附件");
      if (observed === "unknown") throw incomplete();
      // Single-flight the transport across processes. An active writer retains
      // its slot longer than the PUT transport timeout. A loser never starts a
      // second PUT; the portal can safely retry with its unchanged logical key.
      const acquired = rows<Intent>(await retryAtomicConflict(() => db.query(`UPDATE $intent SET writer = $writer,
        write_until = time::now() + 150s WHERE state IN ["pending", "retry"]
        AND (write_until = NONE OR write_until <= time::now()) RETURN AFTER; /* redact */`,
        { intent: i.id, writer: args.writer })));
      if (!acquired.length) throw incomplete();
      // The previous request may have finished as its lease expired.
      const finalCheck = await inspect(storage, i);
      if (finalCheck === "match") return publish(db, i);
      if (finalCheck === "unknown") throw incomplete();
    }
    await storage.putObject({ key: i.storage_key, contentType: meta.contentType, bytes });
    if (await inspect(storage, i) !== "match") throw incomplete();
  }
  return publish(db, i);
}

export async function reconcileUploads(db: ClaimsQueryable, storage: ClaimsAttachmentStorage): Promise<void> {
  const due = rows<Intent>(await db.query(`SELECT * FROM claim_upload_intent
    WHERE state IN ["pending","retry"] AND next_check <= time::now()
    ORDER BY next_check ASC LIMIT 16; /* redact */`));
  for (const i of due) {
    // Advance before I/O: one unreadable object cannot starve younger reservations.
    const changed = rows<Intent>(await db.query(`UPDATE $intent SET next_check = time::now() + 10m
      WHERE state IN ["pending","retry"] AND next_check <= time::now() RETURN AFTER; /* redact */`, { intent: i.id }));
    if (!changed.length) continue;
    const state = await inspect(storage, i);
    if (state === "match") await publish(db, i);
    if (state === "missing") {
      // Remove from active pending, but retain identity and keep checking. A PUT
      // accepted before process death may still finish after this 404. Never unlink.
      await db.query(`UPDATE $intent SET state = "retry", next_check = time::now() + 6h
        WHERE state IN ["pending","retry"]; /* redact */`, { intent: i.id });
    }
  }
}
