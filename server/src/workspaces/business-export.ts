import { createHash } from "node:crypto";
import { archiveLabel } from "@surreal-ck/shared/archive-name";
import { ATTACHMENT_OFFICE_MIME_BY_EXTENSION } from "../claims-portal/constants";
import { buildClaimsAttachmentKey } from "../claims-portal/storage";

// Only shared business data. Never infer scope from INFO FOR DB or client input.
export const BUSINESS_TABLES = [
  "sheet", "workbook", "workbook_template", "dashboard_page",
  "resource_item", "resource_record_link", "import_batch", "import_batch_sheet", "import_batch_row",
  "office_task", "office_message",
  "bankruptcy_case", "creditor_announcement", "creditor_roster", "creditor_payout_account",
  "claim_submission", "claim_paper_task", "claim_paper_check", "claim_paper_audit", "claim_paper_addition", "claim_paper_disposition", "claim_decision", "claim_decision_draft", "claim_objection",
  "claim_progress_event", "claim_supplement", "claim_supplement_template",
  "claim_transfer_record", "court_ruling", "distribution_batch_item", "employee_claim",
  "enterprise_ledger", "estate_asset", "estate_expense", "interest_calculation",
  "legal_reference", "reorg_investor", "reorg_plan_milestone", "reconciliation_finding",
  "data_check_finding", "data_check_finding_event", "data_check_run", "finding_assignment",
  "finding_assignment_event", "risk_check_run", "claim_attachment",
] as const;

// Frozen field list. Do not include control values, raw errors or deduplication material.
const fieldsByTable = new Map<string, string>([
  ["sheet", "id column_defs created_at label table_name template_sheet_key updated_at workbook"],
  ["workbook", "id created_at last_opened_sheet name risk_reminders_enabled template template_key updated_at"],
  ["workbook_template", "id accent builtin check_rules column_defs created_at default_dashboard default_name default_name_en description description_en icon key label label_en quick_tasks roster_meeting_presets row_analysis sheet_defs sort_order updated_at"],
  ["dashboard_page", "id created_at description slug title updated_at widgets workbook"],
  ["resource_item", "id confidence content_hash created_at created_by evidence evidence_hash quality resource_type source_hash source_title source_trust source_url structured_payload summary tags title updated_at"],
  ["resource_record_link", "id created_at created_by in out"],
  ["import_batch", "id completed_at created_by file_digest file_name mapping_version mode started_at status updated_at workbook"],
  ["import_batch_sheet", "id batch created_at created_by imported_count mapping_version mappings rejected_count sheet_name status target_sheet updated_at"],
  ["import_batch_row", "id batch created_at created_by field reason sheet_name source_cells source_row_number status target_record target_updated_at updated_at"],
  ["office_task", "id assignee assigner brief completion created_at depth due_at goal parent result status updated_at"],
  ["office_message", "id author body created_at in_reply_to mentions task to"],
  ["bankruptcy_case", "id acceptance_date administrator_name bankruptcy_declared_at case_name case_number paper_zone claims_table_published_date court_approved_remuneration court_name currency_code debtor_name filing_deadline first_meeting_date last_distribution_notice_date procedure_conversions procedure_type reorg_order_date reorg_plan_deadline reorg_supervision_report require_partner_approval supplement_fee_standard updated_at"],
  ["creditor_announcement", "id body_markdown case_name category contact_info created_at created_by debtor_name filing_deadline meeting_preview pinned previous_version published_at status title updated_at version"],
  ["creditor_roster", "id contact_channel contact_name created_at employee_claim_id identity_code name reorg_group_summary subject_type transfer_identity_pending updated_at voting_weight"],
  ["creditor_payout_account", "id account_name account_number bank_code bank_name roster_id updated_at"],
  ["claim_paper_addition", "id submission_id sequence_no corrects reason received note files actor actor_name decision_version created_at"],
  ["claim_paper_disposition", "id addition outcome reason request_text decision_version actor actor_name created_at"],
  ["claim_paper_check", "id submission_id outcome reviewer reviewed_at reason"],
  ["claim_paper_audit", "id submission_id attachment_id action actor created_at"],
  ["claim_paper_task", "id roster member actor creditor identity_code assigned_by assigned_at state closed_at closed_by"],
  ["claim_submission", "id paper_task paper_actor paper_name paper_received paper_source paper_zone paper_review claim_items created_at fixed_interest identity_code interest_end interest_method interest_start is_late_supplement manager_note penalty portal_stage portal_stage_by principal rate_segments roster_id statement status submitted_at supplement_fee_note supplement_fee_status updated_at"],
  ["claim_decision", "id approval_draft_id approved_at approved_by confirmed_interest confirmed_penalty confirmed_principal drafted_by item_decisions published_at published_by reason submission_id temporary_voting_note temporary_voting_weight unconfirmed_amount version"],
  ["claim_decision_draft", "id confirmed_interest confirmed_penalty confirmed_principal drafted_by item_decisions reason review_comment reviewed_at reviewed_by status submission_id submission_updated_at temporary_voting_note temporary_voting_weight unconfirmed_amount updated_at version"],
  ["claim_objection", "id created_at grounds kind lawsuit_case_no manager_reply objector_name objector_roster_id replied_at requested_amount status target_submission_id"],
  ["claim_progress_event", "id actor created_at stage submission_id"],
  ["claim_supplement", "id actor attachment_ids body created_at direction due_at request_id submission_id template_key"],
  ["claim_supplement_template", "id body key label"],
  ["claim_transfer_record", "id created_at note notice_date original_creditor_name original_identity_code recorded_by roster_id submission_id transfer_amount transferee_identity_code transferee_name transferee_subject_type"],
  ["court_ruling", "id created_at ruled_at ruling_number ruling_type submission_ids summary"],
  ["distribution_batch_item", "id allocated_amount batch_name confirmed_amount creditor_name disposition escrow_receipt_no identity_hint is_disputed_reserve judgment_note line_no original_item_id parent_batch_name payout_status priority_tier receipt_no roster_id ruling_id submission_ids updated_at"],
  ["employee_claim", "id account_name account_number bank_code bank_name compensation_amount created_at employee_name identity_code note publicity_status total_amount updated_at wage_amount"],
  ["enterprise_ledger", "id book_interest contract_ref created_at identity_code note principal updated_at"],
  ["estate_asset", "id appraisal_value asset_name category collateral_tag created_at note realized_net_value secured_creditor_code status updated_at"],
  ["estate_expense", "id amount created_at kind note paid title updated_at"],
  ["interest_calculation", "id calculated_at days_total inputs penalty_amount rule_version segments submission_id total_amount total_interest"],
  ["legal_reference", "id content_public_id content_version_id created_at created_by locator note published_on source_url title"],
  ["reorg_investor", "id committed_amount contact_note created_at deposit_amount deposit_disposition deposit_disposition_amount deposit_disposition_note investor_name investor_role linked_estate_asset_id paid_amount status updated_at"],
  ["reorg_plan_milestone", "id actual_paid_amount created_at due_date installment_title planned_amount status supervision_note target_group updated_at"],
  ["reconciliation_finding", "id categories created_at identity_code linked_submission_id manager_note state updated_at updated_by"],
  ["data_check_finding", "id active_assignment category created_by evidence_fingerprint explanation field first_run first_seen_at handlers last_run last_seen_at occurrences record resolution_reason resolved_at rule_key rule_version run_history sheet stable_key status workbook"],
  ["data_check_finding_event", "id actor after_value before_value created_at field finding kind reason"],
  ["data_check_run", "id completed_at created_by finding_count rules_version scanned_count scope_sheets stale started_at status total_count updated_at workbook"],
  ["finding_assignment", "id assignee completion_condition created_at created_by due_at findings resource_refs review_reason reviewed_at reviewer status submission_note submitted_at updated_at version"],
  ["finding_assignment_event", "id actor assignment created_at kind note"],
  ["risk_check_run", "id check_date completed_at employee started_at status"],
  ["claim_attachment", "id attachment_type byte_size content_type created_at file_name submission_id uploaded_at"],
]);

type Row = Record<string, unknown>;
type Source = {
  db: string;
  check: () => Promise<void>;
  query: (sql: string, params: Row) => Promise<unknown>;
  download: (id: string, key: string) => Promise<Uint8Array>;
};

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("workspace-export-incomplete");
}
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, (_, v) => {
  if (typeof v === "bigint") return v.toString();
  requireValid(typeof v !== "number" || Number.isFinite(v));
  return v;
}));

// Keep the physical table as an unambiguous directory and the page number as the
// first component. A display label must never control a directory or extension.
function tablePath(table: string, page: number, label?: string) {
  const base = "tables/" + table + "/" + page;
  const suffix = label && archiveLabel(label, 99 - Buffer.byteLength(base + "-.json"));
  return base + (suffix ? "-" + suffix : "") + ".json";
}

// Keep only supported portal extensions. Never promote an unknown legacy
// suffix to a double-clickable executable. Budget the entire ustar name in UTF-8.
const attachmentExtensions = new Set(["pdf", "png", "jpg", "jpeg", "txt",
  ...Object.keys(ATTACHMENT_OFFICE_MIME_BY_EXTENSION)]);

function attachmentPath(sequence: number, name: string): string {
  const prefix = "attachments/" + String(sequence).padStart(3, "0") + "-";
  const leaf = name.split(/[\\/]/u).at(-1)!.trim().replace(/[ .]+$/u, "");
  const dot = leaf.lastIndexOf(".");
  const extension = dot < 0 ? "" : attachmentExtensions.has(leaf.slice(dot + 1).toLowerCase())
    ? leaf.slice(dot) : ".bin";
  const stem = dot < 0 ? leaf : leaf.slice(0, dot);
  const label = archiveLabel(stem.replace(/\.{2,}/gu, "_"), 99 - Buffer.byteLength(prefix + extension));
  return prefix + (label || "attachment") + extension;
}

function* file(path: string, bytes: Uint8Array) {
  requireValid(Buffer.byteLength(path) <= 99 && bytes.length < 8 ** 11);
  const h = Buffer.alloc(512);
  h.write(path);
  const oct = (n: number, size: number) => n.toString(8).padStart(size - 1, "0") + "\0";
  h.write(oct(384, 8) + oct(0, 8) + oct(0, 8) + oct(bytes.length, 12) + oct(0, 12) + "        0", 100);
  h.write("ustar\x0000", 257);
  h.write(oct(h.reduce((a, b) => a + b, 0), 7) + " ", 148);
  yield h;
  yield bytes;
  if (bytes.length % 512) yield Buffer.alloc(512 - bytes.length % 512);
}

export class BusinessArchiveChanged extends Error {
  constructor() { super("workspace-export-incomplete"); }
}

// Only a confirmed second-pass mismatch, never a generic error, can yield this.
// Older clients reject because the usual success marker and manifest are absent.
export function businessArchiveChangedTrailer(): Uint8Array {
  return Buffer.concat([...file("EXPORT_CHANGED", Buffer.from("workspace-business-changed-v1")), Buffer.alloc(1024)]);
}

async function query(src: Source, sql: string, vars: Row = {}): Promise<Row[]> {
  const result = await src.query(sql + " /* redact */", vars);
  requireValid(Array.isArray(result) && result.length === 1 && Array.isArray(result[0]));
  return result[0];
}

async function* scan(src: Source) {
  const dynamic = new Set<string>();
  for (const table of ["claim_upload_intent", ...BUSINESS_TABLES]) {
    requireValid(table === "claim_upload_intent" || fieldsByTable.has(table));
    yield* pages(src, table, dynamic);
  }
  for (const table of dynamic) yield* pages(src, table, dynamic);
}

async function* pages(src: Source, table: string, dynamic: Set<string>) {
  let cursor: unknown;
  const fields = table === "claim_upload_intent"
    ? "id, attachment_id, state, sha256, byte_size, storage_key"
    : fieldsByTable.has(table)
      ? (fieldsByTable.get(table)! + (table === "claim_attachment" ? " storage_key" : ""))
        .split(" ").map(key => "`" + key + "`").join(", ")
      : "*";
  for (let page = 0;; page++) {
    const conditions = [table === "office_message" ? "to = NONE" : "",
      table === "claim_upload_intent" ? "(paper_addition_actor = NONE OR paper_addition != NONE)" : "", cursor ? "id > $cursor" : ""].filter(Boolean);
    const rows = await query(src, `SELECT ${fields} FROM type::table($tableName)
      ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""} ORDER BY id LIMIT 100 TIMEOUT 15s;`,
    cursor ? { tableName: table, cursor } : { tableName: table });
    for (const row of rows) {
      requireValid(row.id && String(row.id).startsWith(table + ":"));
      if (table === "sheet") {
        const name = row.table_name;
        if (name === "creditor_roster" || name === "enterprise_ledger") continue;
        requireValid(typeof name === "string" && /^(ent_[a-z0-9_]{1,59}|mtg_arch_[a-z0-9_]{1,54})$/.test(name));
        dynamic.add(name);
      }
    }
    if (!page || rows.length) yield { rows, table, page };
    if (rows.length < 100) return;
    const next = rows.at(-1)?.id;
    requireValid(next && String(next) !== String(cursor));
    cursor = next;
  }
}

export async function* exportBusiness(src: Source) {
  const files: Array<{path: string; sha256: string; bytes: number; rows?: number; attachment?: string; verifiedAtUpload?: boolean}> = [];
  let attachmentSequence = 0;
  const intents = new Map<string, Row>();
  const labels = new Map<string, string>();
  const fingerprints: string[] = [];
  const startedAt = new Date().toISOString();
  const identity: unknown[] = await query(src, "RETURN [session::db(), session::ac()];");
  requireValid(identity[0] === src.db && identity[1] === "admin");
  await src.check();
  for await (const entry of scan(src)) {
    const { table, page, rows } = entry;
    fingerprints.push(digest(encode(entry)));
    if (table === "sheet") {
      for (const row of rows) {
        if (typeof row.table_name === "string" && typeof row.label === "string" && !fieldsByTable.has(row.table_name)) {
          labels.set(row.table_name, row.label);
        }
      }
    }
    if (table === "claim_upload_intent") {
      for (const row of rows) {
        const id = String(row.attachment_id);
        requireValid(row.state === "ready" && !intents.has(id));
        intents.set(id, row);
      }
      continue;
    }
    const firstAttachment = files.length;
    if (table === "claim_attachment") {
      for (const row of rows) {
        const id = String(row.id);
        const intent = intents.get(id);
        const key = String(row.storage_key);
        requireValid(typeof row.file_name === "string" && String(row.submission_id).startsWith("claim_submission:"));
        requireValid(key === buildClaimsAttachmentKey({ workspaceDb: src.db, submissionId: String(row.submission_id),
          attachmentId: id, fileName: row.file_name }) && !key.split("/").some(p => !p || p === "." || p === ".."));
        requireValid(intent || !id.startsWith("claim_attachment:u_"));
        const body = await src.download(id, key);
        const sha256 = digest(body);
        requireValid(body.byteLength === row.byte_size && (!intent || (intent.byte_size === row.byte_size &&
          intent.storage_key === key && intent.sha256 === sha256)));
        intents.delete(id);

        const path = attachmentPath(++attachmentSequence, row.file_name);
        files.push({ path, sha256, bytes: body.byteLength, attachment: id, verifiedAtUpload: !!intent });
        yield* file(path, body);
      }
    }
    const keys = fieldsByTable.get(table)?.split(" ");
    const bytes = encode(keys ? rows.map((row, index) => {
      const projected = Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
      // Reuse the manifest path for this page, without a second attachment index.
      if (table === "claim_attachment") projected.archive_path = files[firstAttachment + index].path;
      return projected;
    }) : rows);
    const path = tablePath(table, page, labels.get(table));
    files.push({ path, bytes: bytes.length, rows: rows.length, sha256: digest(bytes) });
    yield* file(path, bytes);
  }
  requireValid(intents.size === 0);
  // Independent second read detects concurrent edits; not a point-in-time database backup.
  let n = 0;
  for await (const entry of scan(src)) {
    if (fingerprints[n++] !== digest(encode(entry))) throw new BusinessArchiveChanged();
  }
  if (n !== fingerprints.length) throw new BusinessArchiveChanged();
  await src.check();
  yield* file("manifest.json", encode({
    version: 1, startedAt, finishedAt: new Date().toISOString(), files,
    scope: "shared business tables, registered worksheets and claim originals; two-pass read",
    excluded: ["private conversations and addressed reports", "private meeting content and sealed evidence (registered worksheets included)", "credentials", "internal control data", "external URLs (not fetched)"],
  }));
  yield* file("EXPORT_OK", Buffer.from("workspace-business-v1\n"));
  yield Buffer.alloc(1024);
}
