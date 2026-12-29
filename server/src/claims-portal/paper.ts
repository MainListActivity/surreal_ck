import { paperHistory, addPaperRecord, verifyPaper } from "./paper-additions";
import { StringRecordId, isRetryableConflict } from "surrealdb";
import { claimReceiptNo } from "@surreal-ck/shared/claims-portal";
import { HttpError } from "../http-error";
import { toSurrealNone } from "../db/surreal-values";
import { assertSubmissionComplete, normalizeDraft } from "./validation";
import type { ClaimsQueryable } from "./service";

type Row = Record<string, unknown>;
const blocked = () => new HttpError(409, "paper-conflict", "该户已有申报或记录已变化，请刷新核对");
const invalid = () => new HttpError(400, "paper-invalid", "请检查案件时区、收到日期、来源和申报明细");

export function paperToday(zone: string, now: number) {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch { throw invalid(); }
}

function rosterRef(value: unknown) {
  if (typeof value !== "string" || !/^creditor_roster:[^:\s]+$/u.test(value)) throw invalid();
  return new StringRecordId(value);
}

async function query(db: ClaimsQueryable, sql: string, vars: Row): Promise<Row[]> {
  const result = await db.query(sql + " /* redact */", vars);
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw blocked();
  return result[0];
}

export async function paperIntake(db: ClaimsQueryable, actor: string, name: string, body: Row, now: number, task?: string) {
  const roster = rosterRef(body.rosterId);
  const [info] = await query(db, `SELECT case_name, paper_zone, filing_deadline, acceptance_date,
    fn::paper_intake_ready() AS ready FROM bankruptcy_case:current`, {});
  if (!info?.ready) throw new HttpError(409, "paper-case-required", "请先登记案件");
  const zone = String(info.paper_zone ?? body.zone ?? "Asia/Shanghai");
  const today = paperToday(zone, now);
  const [existing] = await query(db, `SELECT id, status, paper_actor, paper_source, paper_received, paper_review,
    claim_items, statement, submitted_at, portal_stage FROM claim_submission WHERE roster_id=$roster LIMIT 1`, { roster });
  if (existing?.paper_actor && existing.status !== "draft") {
    if (body.action === "read" && body.includeHistory === true) return { zone, today, fixed: true, submittedId: String(existing.id) };
    if (body.action === "history") {
      return { zone, today, fixed: true, history: await paperHistory(db, existing, actor) };
    }
    if (body.action === "verify") return verifyPaper(db, existing, actor, body);
    if (body.action === "add" || body.action === "dispose") return addPaperRecord(db, existing, actor, name, body, today);
    throw blocked();
  }
  if (body.action === "history") throw blocked();
  if (body.action === "read") {
    if (!existing) return { zone, today, fixed: Boolean(info.paper_zone) };
    if (existing.paper_actor !== actor || existing.status !== "draft") throw blocked();
    const files = await query(db, "SELECT id, file_name, byte_size FROM claim_attachment WHERE submission_id=$id", { id: existing.id });
    return { zone, today, fixed: true, draft: { id: String(existing.id), source: existing.paper_source,
      received: existing.paper_received, review: existing.paper_review, items: existing.claim_items, statement: existing.statement,
      files: files.map(f => ({ id: String(f.id), name: f.file_name, size: f.byte_size })) } };
  }
  if (body.action === "submit") {
    if (!existing || existing.paper_actor !== actor || existing.status !== "draft" || String(existing.id) !== body.id) throw blocked();
    const files = body.files;
    if (!Array.isArray(files) || !files.length || files.some(id => typeof id !== "string" || !id.startsWith("claim_attachment:"))) throw invalid();
    const [saved] = await query(db, `UPDATE $id SET status="submitted", portal_stage="submitted",
      portal_stage_by="paper-manager", submitted_at=time::now(), updated_at=time::now()
      WHERE status="draft" AND paper_actor=$actor AND roster_id=$roster
        AND roster_id.identity_code=identity_code AND roster_id.transfer_identity_pending != true
        AND (SELECT id FROM claim_upload_intent WHERE submission_id=$id AND state!="ready" LIMIT 1)=[]
        AND array::sort((SELECT VALUE id FROM claim_attachment WHERE submission_id=$id))=array::sort($files)
      RETURN AFTER`, { id: existing.id, actor, roster, files: files.map(id => new StringRecordId(id)) });
    if (!saved) throw blocked();
    return { receipt: claimReceiptNo(String(saved.id)), review: existing.paper_review };
  }
  if (body.action !== "begin" || existing) throw blocked();
  const { received, source, items } = body;
  if (body.zone !== zone || typeof received !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(received)
    || !Number.isFinite(Date.parse(received)) || new Date(received).toISOString().slice(0, 10) !== received
    || received > today || typeof source !== "string" || !source.trim() || source.length > 128
    || !Array.isArray(items) || !items.length || items.length > 100) throw invalid();
  const draft = normalizeDraft({ claim_items: items, statement: body.statement }, info.acceptance_date);
  assertSubmissionComplete(draft);
  const deadline = info.filing_deadline ?? (await query(db, `SELECT filing_deadline,pinned,published_at FROM creditor_announcement
    WHERE status="published" ORDER BY pinned DESC,published_at DESC LIMIT 1`, {}))[0]?.filing_deadline;
  const review = typeof deadline === "string" && received > deadline;
  try {
    await db.query(`BEGIN TRANSACTION;
      IF !fn::paper_intake_ready() OR bankruptcy_case:current.case_name=NONE { THROW "paper-conflict"; };
      IF bankruptcy_case:current.paper_zone=NONE { UPDATE bankruptcy_case:current SET paper_zone=$zone; };
      IF bankruptcy_case:current.paper_zone!=$zone OR $roster.identity_code=NONE
        OR $roster.transfer_identity_pending=true OR $roster.employee_claim_id!=NONE
        OR $roster.identity_code!=$identity OR $roster.name!=$creditor { THROW "paper-conflict"; };
      CREATE claim_submission SET roster_id=$roster, identity_code=$identity, status="draft",
        ${task ? "paper_task=$task," : ""} paper_actor=$actor, paper_name=$name, paper_received=$received, paper_source=$source,
        paper_zone=$zone, paper_review=$review, principal=$principal, fixed_interest=$interest,
        penalty=$penalty, claim_items=$items, statement=$statement;
      COMMIT TRANSACTION; /* redact */`, { actor, name, roster, zone, received, ...(task ? {task:new StringRecordId(task)} : {}), source: source.trim(), review,
        identity: body.identity, creditor: body.creditor, principal: toSurrealNone(draft.principal),
        interest: toSurrealNone(draft.fixed_interest), penalty: toSurrealNone(draft.penalty),
        items: draft.claim_items, statement: toSurrealNone(draft.statement) });
  } catch (e) {
    if (isRetryableConflict(e) || /paper-conflict|claim_submission_roster_unique|already contains/i.test(String(e))) throw blocked();
    throw e;
  }
  return { created: true };
}
