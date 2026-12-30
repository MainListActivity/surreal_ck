import { StringRecordId, isRetryableConflict } from "surrealdb";
import type { PaperAddition, PaperCheck, PaperHistory, PaperProgress } from "@surreal-ck/shared/claims-portal";
import { toIsoDateTimeString, toSurrealNone } from "../db/surreal-values";
import { HttpError } from "../http-error";
import type { ClaimsQueryable } from "./service";

type Row = Record<string, unknown>;
const conflict = () => new HttpError(409, "paper-conflict", "材料或审定版本已变化，请刷新核对");
const invalid = () => new HttpError(400, "paper-invalid", "请核对收到日期、说明及材料");

async function rows(db: ClaimsQueryable, sql: string, bindings: Row): Promise<Row[]> {
  const data = await db.query(sql + "; /* redact */", bindings);
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw conflict();
  return data[0];
}

export async function paperProgress(db: ClaimsQueryable, submission: unknown, latest: number): Promise<PaperProgress[]> {
  const list = await rows(db, `SELECT sequence_no, received, created_at, decision_version, corrects.sequence_no AS previous,
    (SELECT outcome, request_text, decision_version FROM claim_paper_disposition WHERE addition=$parent.id LIMIT 1)[0] AS disposition
    FROM claim_paper_addition WHERE submission_id=$submission ORDER BY sequence_no`, { submission });
  const replaced = new Set(list.map(row => row.previous));
  return list.filter(row => !replaced.has(row.sequence_no)).map(row => {
    const review = row.disposition as Row | undefined;
    const checked = review?.outcome === "retain" || (review?.outcome === "reconsider" && latest > Number(review.decision_version));
    return { version: Number(row.sequence_no), received: String(row.received), at: toIsoDateTimeString(row.created_at)!,
      status: review?.outcome === "return" ? "requested" : checked ? "checked"
        : row.decision_version ? "checking" : "received",
      ...(review?.outcome === "return" ? { request: String(review.request_text) } : {}) };
  });
}

async function readPaperCheck(db: ClaimsQueryable, existing: Row, actor: string): Promise<PaperCheck> {
  const [row] = await rows(db, "SELECT outcome, reviewer, reason, reviewed_at FROM claim_paper_check WHERE submission_id=$id LIMIT 1", { id: existing.id });
  if (!row) return { outcome: "legacy" };
  if (row.outcome === "pending") {
    if (actor !== existing.paper_actor) return { outcome: "pending", canVerify: true };
    const others = await rows(db, 'SELECT id FROM user WHERE kind="human" AND is_admin=true AND disabled_at=NONE AND subject!=$actor LIMIT 1', { actor });
    return { outcome: "pending", canExcept: !others.length };
  }
  if (row.outcome !== "verified" && row.outcome !== "exception") throw conflict();
  return { outcome: row.outcome, reviewer: String(row.reviewer), at: toIsoDateTimeString(row.reviewed_at)!,
    ...(row.outcome === "exception" ? { reason: String(row.reason) } : {}) };
}

export async function verifyPaper(db: ClaimsQueryable, existing: Row, actor: string, body: Row) {
  if (String(existing.id) !== body.id) throw conflict();
  const exception = body.outcome === "exception";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (body.confirm !== true || (exception ? !reason || reason.length > 2000 : body.outcome !== "verified" || reason)) throw invalid();
  try {
    const result = await rows(db, `UPDATE claim_paper_check SET outcome=$outcome, reviewer=$actor,
      reason=$reason, reviewed_at=time::now() WHERE submission_id=$id AND outcome="pending" RETURN AFTER`,
      { id: existing.id, actor, outcome: body.outcome, reason: exception ? reason : toSurrealNone(null) });
    if (result.length !== 1) throw conflict();
    return { saved: true };
  } catch (error) {
    if (String(error).includes("paper-check-denied")) throw new HttpError(403, "paper-check-denied", "不符合独立复核条件");
    if (isRetryableConflict(error)) throw conflict();
    throw error;
  }
}

export async function paperHistory(db: ClaimsQueryable, existing: Row, actor: string): Promise<PaperHistory> {
  const submission = existing.id;
  const [items, staged, decisions, check] = await Promise.all([
    rows(db, `SELECT *, files.file_name AS names, corrects.sequence_no AS previous,
      (SELECT * FROM claim_paper_disposition WHERE addition=$parent.id LIMIT 1)[0] AS disposition
      FROM claim_paper_addition WHERE submission_id=$submission ORDER BY sequence_no DESC`, { submission }),
    rows(db, `SELECT attachment_id, file_name FROM claim_upload_intent WHERE submission_id=$submission
      AND state="ready" AND paper_addition_actor=$actor AND paper_addition=NONE`, { submission, actor }),
    rows(db, "SELECT version FROM claim_decision WHERE submission_id=$submission ORDER BY version DESC LIMIT 1", { submission }),
    readPaperCheck(db, existing, actor),
  ]);
  // Resolve only participants in this admin history. The portal uses paperProgress separately.
  const enteredBy = String(existing.paper_actor);
  const subjects = new Set([enteredBy]);
  if (check.reviewer) subjects.add(check.reviewer);
  for (const item of items) {
    subjects.add(String(item.actor));
    const review = item.disposition as Row | undefined;
    if (review) subjects.add(String(review.actor));
  }
  const active = await rows(db, `SELECT subject, display_name, email FROM user
    WHERE kind="human" AND disabled_at=NONE AND subject IN $subjects`, { subjects: [...subjects] });
  const members = active.map(member => ({
    subject: String(member.subject),
    label: String(member.display_name ?? "").trim() || String(member.email),
  }));
  return { enteredBy, members, check, submission: String(submission), received: String(existing.paper_received), at: toIsoDateTimeString(existing.submitted_at)!,
    decision: Number(decisions[0]?.version ?? 0), stage: String(existing.portal_stage),
    staged: staged.map(file => ({ id: String(file.attachment_id), name: String(file.file_name) })),
    items: items.map((item): PaperAddition => {
      const review = item.disposition as Row | undefined;
      return { id: String(item.id), version: Number(item.sequence_no), received: String(item.received),
        at: toIsoDateTimeString(item.created_at)!, actor: String(item.actor), by: String(item.actor_name), note: String(item.note),
        files: (item.names as string[] | undefined) ?? [], decision: Number(item.decision_version),
        ...(item.previous ? { previous: Number(item.previous), reason: String(item.reason) } : {}),
        ...(review ? { review: { outcome: review.outcome as NonNullable<PaperAddition["review"]>["outcome"],
          decision: Number(review.decision_version), request: String(review.request_text), actor: String(review.actor), by: String(review.actor_name), reason: String(review.reason), at: toIsoDateTimeString(review.created_at)! } } : {}) };
    }) };
}

function reference(value: unknown) {
  if (typeof value !== "string" || !/^claim_paper_addition:(?:[a-z0-9_]+|⟨[a-z0-9_]+⟩)$/u.test(value)) throw invalid();
  return new StringRecordId(value);
}

export async function addPaperRecord(db: ClaimsQueryable, existing: Row, actor: string, name: string, body: Row, today: string) {
  const submission = existing.id;
  if (String(submission) !== body.id) throw conflict();
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length > 4000) throw invalid();
  try {
    if (body.action === "dispose") {
      const item = reference(body.addition);
      const request = body.outcome === "return" && typeof body.request === "string" ? body.request.trim() : "";
      if (!reason || typeof body.outcome !== "string" || !["return","retain","reconsider"].includes(body.outcome)
        || !Number.isSafeInteger(body.decision) || (body.outcome === "return" && !request) || request.length > 4000) throw invalid();
      await db.query(`BEGIN TRANSACTION;
        IF $item.submission_id != $submission OR $submission.roster_id.transfer_identity_pending = true
          OR $submission.roster_id.identity_code != $submission.identity_code { THROW "paper-conflict"; };
        CREATE claim_paper_disposition SET addition=$item, outcome=$outcome, request_text=$request, decision_version=$decision, reason=$reason, actor=$actor, actor_name=$name;
        COMMIT TRANSACTION; /* redact */`, { submission, item, outcome: body.outcome, request, decision: body.decision, reason, actor, name });
      return { reviewed: true };
    }
    const { received, files, version, decision } = body;
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (typeof received !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(received) || received > today
      || !Number.isFinite(Date.parse(received)) || new Date(received).toISOString().slice(0,10) !== received
      || !Array.isArray(files) || files.length > 100 || new Set(files).size !== files.length
      || files.some(f => typeof f !== "string" || !/^claim_attachment:u_[a-f0-9]{64}$/u.test(f))
      || (!files.length && !note) || note.length > 4000 || (body.corrects && !reason)
      || !Number.isSafeInteger(version) || !Number.isSafeInteger(decision)) throw invalid();
    await db.query(`CREATE claim_paper_addition SET submission_id=$submission, sequence_no=$version,
      decision_version=$decision, corrects=$prior, reason=$reason, received=$received, note=$note,
      files=$files, actor=$actor, actor_name=$name; /* redact */`, {
      submission, version, decision, prior: body.corrects ? reference(body.corrects) : toSurrealNone(null),
      reason, received, note, files: files.map((id: string) => new StringRecordId(id)), actor, name,
    });
    return { saved: true };
  } catch (e) {
    if (String(e).includes("paper-operator-denied")) throw new HttpError(403, "paper-operator-denied", "当前身份或工作区状态不允许操作");
    if (isRetryableConflict(e) || /paper-conflict|paper_sequence_unique|paper_disposition_unique|already contains/i.test(String(e))) throw conflict();
    throw e;
  }
}
