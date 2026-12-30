import { localTimestamp } from "./local-time";
// 债权对账：三列并排（债权人申报 / 企业账面 / 系统重算）、四类差异、
// 差异结论与补充往返、CSV 导出。全部浏览器直连；差异判定为确定性纯函数，
// 金额比较以「分」为粒度（|差| > 0.005 视为不一致），不引入浮点歧义。
// 四类差异枚举与 docs/claims-reconciliation/data-model.md 一致，不允许第五类。

import { DateTime, StringRecordId } from "surrealdb";
import {
  claimCsvCell,
  claimIdentityHint,
  claimReceiptNo,
  CLAIM_NATURE_LABELS,
  CLAIM_OBJECTION_STATUS_LABELS,
  isClaimAttachmentType,
  isClaimNature,
  OPEN_CLAIM_OBJECTION_STATUSES,
  publicClaimStage,
  type PaperCheckOutcome,
  type ClaimAttachmentType,
  type ClaimItem,
  type ClaimItemDecision,
  type ClaimNature,
  type ClaimObjectionKind,
  type ClaimObjectionStatus,
  type ClaimProgressStage,
  type SupplementFeeStatus,
} from "@surreal-ck/shared/claims-portal";
import { roundCents } from "@surreal-ck/shared/claims-interest";
import { saveCourtRuling, type CourtRulingInput } from "./bankruptcy-case";
import type { InterestCalculationRow } from "./claims-interest";
import type { SurrealConn } from "./surreal";

export type ReconCategory =
  | "amount_mismatch"
  | "interest_mismatch"
  | "missing_evidence"
  | "identity_mismatch";

export const RECON_CATEGORY_LABELS: Record<ReconCategory, string> = {
  amount_mismatch: "金额差",
  interest_mismatch: "利息差",
  missing_evidence: "缺合同或证据",
  identity_mismatch: "身份不符",
};

export const FINDING_STATE_LABELS: Record<string, string> = {
  open: "待处理",
  waiting_creditor: "等待债权人补充",
  resolved: "已结论",
};

const CENT = 0.005;

export type RosterInput = {
  id?: unknown;
  identity_code?: unknown;
  name?: unknown;
  subject_type?: unknown;
  contact_name?: unknown;
  contact_channel?: unknown;
  transfer_identity_pending?: boolean;
};

export type LedgerInput = {
  id?: unknown;
  identity_code?: unknown;
  principal?: unknown;
  book_interest?: unknown;
};

export type SubmissionInput = {
  id?: unknown;
  roster_id?: unknown;
  identity_code?: unknown;
  principal?: unknown;
  fixed_interest?: unknown;
  penalty?: unknown;
  claim_items?: unknown;
  interest_start?: unknown;
  interest_end?: unknown;
  interest_method?: unknown;
  status?: unknown;
  paper_received?: unknown;
  paper_zone?: unknown;
  paper_review?: unknown;
  paper_check?: PaperCheckOutcome;
  portal_stage?: unknown;
  submitted_at?: unknown;
  created_at?: unknown;
  manager_note?: unknown;
  is_late_supplement?: boolean;
  supplement_fee_status?: SupplementFeeStatus;
  supplement_fee_note?: string;
};

export type DecisionInput = {
  id?: unknown;
  submission_id?: unknown;
  version?: unknown;
  confirmed_principal?: unknown;
  confirmed_interest?: unknown;
  confirmed_penalty?: unknown;
  unconfirmed_amount?: unknown;
  reason?: unknown;
  published_at?: unknown;
  item_decisions?: ClaimItemDecision[];
  temporary_voting_weight?: unknown;
  temporary_voting_note?: unknown;
  drafted_by?: string;
  approved_by?: string;
  approved_at?: unknown;
};

export type ReconDecision = {
  version: number;
  confirmed_principal: number;
  confirmed_interest: number;
  confirmed_penalty: number;
  unconfirmed_amount: number;
  reason: string;
  published_at: string | null;
  item_decisions?: ClaimItemDecision[];
  temporary_voting_weight?: number;
  temporary_voting_note?: string;
  drafted_by?: string;
  approved_by?: string;
  approved_at?: string | null;
};

export type AttachmentInput = {
  id?: unknown;
  submission_id?: unknown;
  attachment_type?: unknown;
  file_name?: unknown;
  content_type?: unknown;
  byte_size?: unknown;
  uploaded_at?: unknown;
};

type ReconClaimItem = Omit<ClaimItem, "title" | "nature"> & {
  title: string | null;
  nature: ClaimNature | null;
};

export type ReconAttachment = {
  id: string;
  attachment_type: ClaimAttachmentType | null;
  file_name: string | null;
  content_type: string | null;
  byte_size: number | null;
  uploaded_at: string | null;
};

/** 某一债权人的三列并排视图。 */
export type ReconRow = {
  identity_code: string;
  name: string | null;
  subject_type: string | null;
  contact_name: string | null;
  contact_channel: string | null;
  roster_id: string | null;
  transfer_identity_pending?: boolean;
  previous_identity_codes?: string[];
  submission_id: string | null;
  /** 申报列：本金 / 固定利息 / 违约金 / 申报状态。 */
  declared_principal: number | null;
  declared_fixed_interest: number | null;
  declared_penalty: number | null;
  declared_status: string | null;
  claim_items: ReconClaimItem[];
  paper?: { received: string; zone: string; review: boolean; check?: PaperCheckOutcome };
  portal_stage: ClaimProgressStage | null;
  submitted_at: string | null;
  manager_note: string | null;
  is_late_supplement?: boolean;
  supplement_fee_status?: SupplementFeeStatus;
  supplement_fee_note?: string;
  /** 最新已发布的审查结论（按 submission_id 取最高 version）。 */
  latest_decision: ReconDecision | null;
  /** 账面列：多条账面按识别码聚合求和。 */
  book_principal: number | null;
  book_interest: number | null;
  /** 重算列：最新一条 interest_calculation 快照（无快照则全 null）。 */
  calculation: InterestCalculationRow | null;
  attachments: ReconAttachment[];
  categories: ReconCategory[];
};

export type ReconFinding = {
  id?: unknown;
  identity_code?: unknown;
  categories?: unknown;
  manager_note?: unknown;
  state?: unknown;
  linked_submission_id?: unknown;
  updated_by?: unknown;
  updated_at?: unknown;
};

export type ClaimSupplement = {
  id?: unknown;
  submission_id?: unknown;
  direction?: unknown;
  body?: unknown;
  actor?: unknown;
  created_at?: unknown;
  due_at?: unknown;
  request_id?: unknown;
  attachment_ids?: unknown;
};

export type ReconObjection = {
  id: unknown;
  target_submission_id: unknown;
  objector_name: string;
  kind: ClaimObjectionKind;
  grounds: string;
  requested_amount?: number;
  status: ClaimObjectionStatus;
  manager_reply?: string;
  lawsuit_case_no?: string;
  created_at: DateTime;
  replied_at?: DateTime;
};

type ClaimFollowUpToken = { roster_id?: unknown; status?: unknown; opened_at?: unknown };
export const CLAIM_FOLLOW_UP_LABELS = {
  not_opened: "未打开",
  opened_unsubmitted: "已打开未提交",
  submitted: "已提交",
  needs_info: "待补正",
  overdue: "补正超期",
} as const;
export type ClaimFollowUpState = keyof typeof CLAIM_FOLLOW_UP_LABELS;
type ClaimFollowUp = { states: ClaimFollowUpState[]; dueAt: string | null };

export function buildClaimFollowUp(input: {
  submissions: SubmissionInput[];
  tokens: ClaimFollowUpToken[];
  supplements: ClaimSupplement[];
  now: number;
}): Map<string, ClaimFollowUp> {
  const result = new Map<string, ClaimFollowUp>();
  for (const token of input.tokens) {
    const rosterId = idStr(token.roster_id);
    if (token.status !== "active" || !rosterId) continue;
    result.set(rosterId, { states: [token.opened_at ? "opened_unsubmitted" : "not_opened"], dueAt: null });
  }
  const answered = new Set(input.supplements.filter((row) => row.direction === "creditor_reply").map((row) => idStr(row.request_id)));
  const requests = new Map<string, ClaimSupplement[]>();
  for (const row of input.supplements) {
    const id = idStr(row.submission_id);
    if (row.direction !== "manager_request" || !id) continue;
    const list = requests.get(id) ?? [];
    list.push(row);
    requests.set(id, list);
  }
  for (const submission of input.submissions) {
    const rosterId = idStr(submission.roster_id);
    const submissionId = idStr(submission.id);
    const stage = publicClaimStage(submission.portal_stage, submission.status);
    if (!rosterId || !submissionId || !stage) continue;
    const states: ClaimFollowUpState[] = ["submitted"];
    const thread = requests.get(submissionId) ?? [];
    const pending = thread.filter((row) => !answered.has(idStr(row.id)));
    let deadline = Number.POSITIVE_INFINITY;
    if (stage === "needs_info" && (thread.length === 0 || pending.length > 0)) {
      states.push("needs_info");
      for (const request of pending) {
        const ms = request.due_at instanceof DateTime
          ? request.due_at.toDate().getTime()
          : Date.parse(String(request.due_at));
        if (Number.isFinite(ms)) deadline = Math.min(deadline, ms);
      }
      if (deadline < input.now) states.push("overdue");
    }
    result.set(rosterId, { states, dueAt: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null });
  }
  return result;
}

function idStr(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value && typeof value === "object" && "toString" in value) {
    const s = String(value);
    return s.length > 0 ? s : null;
  }
  return null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function claimItems(value: unknown): ReconClaimItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    const collateralTag = text(item.collateral_tag);
    return [{
      title: text(item.title),
      nature: isClaimNature(item.nature) ? item.nature
        : text(item.nature) === CLAIM_NATURE_LABELS.subordinated ? "subordinated" : null,
      principal: num(item.principal),
      fixed_interest: num(item.fixed_interest),
      penalty: num(item.penalty),
      priority_claim: text(item.priority_claim),
      ...(collateralTag && { collateral_tag: collateralTag }),
      note: text(item.note),
    }];
  });
}

function differs(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return false;
  return Math.abs(a - b) > CENT;
}

/** 四类差异判定（纯函数）。规则与 data-model.md 对齐；不可判定的项不强行归类。 */
export function computeCategories(input: {
  hasRoster: boolean;
  hasLedger: boolean;
  declaredPrincipal: number | null;
  bookPrincipal: number | null;
  bookInterest: number | null;
  recalcInterest: number | null;
  hasSubmission: boolean;
  hasContractAttachment: boolean;
}): ReconCategory[] {
  const categories: ReconCategory[] = [];
  // 身份不符：账面识别码对不上名册（导入期应已拒绝，历史数据仍可能出现）。
  if (input.hasLedger && !input.hasRoster) categories.push("identity_mismatch");
  // 金额差：申报本金与账面本金（聚合）不一致。申报本金缺失时不判。
  if (differs(input.declaredPrincipal, input.bookPrincipal)) categories.push("amount_mismatch");
  // 利息差：系统重算合计利息与账面利息（聚合）不一致。无快照时不判。
  if (differs(input.recalcInterest, input.bookInterest)) categories.push("interest_mismatch");
  // 缺合同或证据：有申报但无 contract 类附件；或无申报（名册/账面上的债权人未交材料）。
  if (input.hasSubmission ? !input.hasContractAttachment : true) {
    categories.push("missing_evidence");
  }
  return categories;
}

function latestCalculation(
  calculations: InterestCalculationRow[],
  bySubmission: Map<string, InterestCalculationRow>,
): void {
  for (const calc of calculations) {
    const key = idStr(calc.submission_id);
    if (!key) continue;
    const prev = bySubmission.get(key);
    const ts = (c: InterestCalculationRow): number => {
      const v = c.calculated_at;
      if (v instanceof DateTime) return v.toDate().getTime();
      const ms = Date.parse(String(v));
      return Number.isNaN(ms) ? 0 : ms;
    };
    if (!prev || ts(calc) >= ts(prev)) bySubmission.set(key, calc);
  }
}

function isoTime(value: unknown): string | null {
  if (value instanceof DateTime) return value.toISOString();
  if (value instanceof Date) return value.toISOString();
  return text(value);
}

function latestDecision(decisions: readonly DecisionInput[]): Map<string, ReconDecision> {
  const bySubmission = new Map<string, ReconDecision>();
  for (const row of decisions) {
    const key = idStr(row.submission_id);
    const version = num(row.version);
    const confirmedPrincipal = num(row.confirmed_principal);
    const confirmedInterest = num(row.confirmed_interest);
    const confirmedPenalty = num(row.confirmed_penalty);
    const unconfirmedAmount = num(row.unconfirmed_amount);
    if (
      !key
      || version === null
      || confirmedPrincipal === null
      || confirmedInterest === null
      || confirmedPenalty === null
      || unconfirmedAmount === null
    ) {
      continue;
    }
    const prev = bySubmission.get(key);
    if (!prev || version > prev.version) {
      bySubmission.set(key, {
        version,
        confirmed_principal: confirmedPrincipal,
        confirmed_interest: confirmedInterest,
        confirmed_penalty: confirmedPenalty,
        unconfirmed_amount: unconfirmedAmount,
        reason: text(row.reason) ?? "",
        published_at: isoTime(row.published_at),
        ...(row.item_decisions?.length && { item_decisions: row.item_decisions }),
        ...(typeof row.temporary_voting_weight === "number" && { temporary_voting_weight: row.temporary_voting_weight }),
        ...(typeof row.temporary_voting_note === "string" && { temporary_voting_note: row.temporary_voting_note }),
        ...(row.approved_by && { drafted_by: row.drafted_by, approved_by: row.approved_by, approved_at: isoTime(row.approved_at) }),
      });
    }
  }
  return bySubmission;
}

/** 按识别码把名册/账面/申报/快照/附件/最新结论装配为三列并排行（纯函数）。 */
export function assembleReconciliation(input: {
  roster: RosterInput[];
  ledger: LedgerInput[];
  submissions: SubmissionInput[];
  calculations: InterestCalculationRow[];
  attachments: AttachmentInput[];
  decisions?: DecisionInput[];
  transfers?: readonly ClaimTransferRecord[];
}): ReconRow[] {
  const rosterByCode = new Map<string, RosterInput>();
  for (const r of input.roster) {
    const code = text(r.identity_code);
    if (code) rosterByCode.set(code, r);
  }
  const rosterCodeById = new Map([...rosterByCode].map(([code, roster]) => [idStr(roster.id), code]));
  const currentByFormerCode = new Map<string, string>();
  const formerCodesByCurrent = new Map<string, string[]>();
  for (const transfer of input.transfers ?? []) {
    const former = transfer.original_identity_code;
    const current = rosterCodeById.get(idStr(transfer.roster_id));
    if (!former || !current || rosterByCode.has(former) || currentByFormerCode.has(former)) continue;
    currentByFormerCode.set(former, current);
    const codes = formerCodesByCurrent.get(current) ?? [];
    codes.push(former);
    formerCodesByCurrent.set(current, codes);
  }
  const ledgerByCode = new Map<string, { principal: number; book_interest: number; count: number }>();
  for (const l of input.ledger) {
    const ledgerCode = text(l.identity_code);
    if (!ledgerCode) continue;
    const code = currentByFormerCode.get(ledgerCode) ?? ledgerCode;
    const agg = ledgerByCode.get(code) ?? { principal: 0, book_interest: 0, count: 0 };
    agg.principal += num(l.principal) ?? 0;
    agg.book_interest += num(l.book_interest) ?? 0;
    agg.count += 1;
    ledgerByCode.set(code, agg);
  }
  const submissionByCode = new Map<string, SubmissionInput>();
  const submissionCode = new Map<string, string>();
  for (const s of input.submissions) {
    const code = text(s.identity_code);
    const id = idStr(s.id);
    if (!code || !id) continue;
    submissionByCode.set(code, s);
    submissionCode.set(id, code);
  }
  const calcBySubmission = new Map<string, InterestCalculationRow>();
  latestCalculation(input.calculations, calcBySubmission);
  const decisionBySubmission = latestDecision(input.decisions ?? []);
  const attachBySubmission = new Map<string, ReconAttachment[]>();
  for (const a of input.attachments) {
    const sub = idStr(a.submission_id);
    const id = idStr(a.id);
    if (!sub || !id) continue;
    const list = attachBySubmission.get(sub) ?? [];
    list.push({
      id,
      attachment_type: isClaimAttachmentType(a.attachment_type) ? a.attachment_type : null,
      file_name: text(a.file_name),
      content_type: text(a.content_type),
      byte_size: num(a.byte_size),
      uploaded_at: a.uploaded_at instanceof DateTime ? a.uploaded_at.toISOString() : text(a.uploaded_at),
    });
    attachBySubmission.set(sub, list);
  }

  const codes = new Set<string>([
    ...rosterByCode.keys(),
    ...ledgerByCode.keys(),
    ...submissionByCode.keys(),
  ]);

  const rows: ReconRow[] = [];
  for (const code of codes) {
    const roster = rosterByCode.get(code);
    const ledger = ledgerByCode.get(code);
    const submission = submissionByCode.get(code);
    const submissionId = submission ? idStr(submission.id) : null;
    const calc = submissionId ? calcBySubmission.get(submissionId) ?? null : null;
    const attachments = submissionId ? attachBySubmission.get(submissionId) ?? [] : [];
    const latest = submissionId ? decisionBySubmission.get(submissionId) ?? null : null;
    const row: ReconRow = {
      identity_code: code,
      name: text(roster?.name),
      subject_type: text(roster?.subject_type),
      contact_name: text(roster?.contact_name),
      contact_channel: text(roster?.contact_channel),
      roster_id: roster ? idStr(roster.id) : null,
      ...(roster?.transfer_identity_pending && { transfer_identity_pending: true }),
      ...(formerCodesByCurrent.has(code) && { previous_identity_codes: formerCodesByCurrent.get(code) }),
      submission_id: submissionId,
      declared_principal: num(submission?.principal),
      declared_fixed_interest: num(submission?.fixed_interest),
      declared_penalty: num(submission?.penalty),
      declared_status: text(submission?.status),
      claim_items: claimItems(submission?.claim_items),
      ...(typeof submission?.paper_received === "string" && typeof submission.paper_zone === "string"
        ? { paper: { received: submission.paper_received, zone: submission.paper_zone, review: submission.paper_review === true, check: submission.paper_check ?? "legacy" } } : {}),
      portal_stage: publicClaimStage(submission?.portal_stage, submission?.status),
      submitted_at: isoTime(submission?.submitted_at) ?? isoTime(submission?.created_at),
      manager_note: text(submission?.manager_note),
      ...(submission?.is_late_supplement && {
        is_late_supplement: true, supplement_fee_status: submission.supplement_fee_status,
        supplement_fee_note: submission.supplement_fee_note,
      }),
      latest_decision: latest,
      book_principal: ledger ? Math.round(ledger.principal * 100) / 100 : null,
      book_interest: ledger ? Math.round(ledger.book_interest * 100) / 100 : null,
      calculation: calc,
      attachments,
      categories: [],
    };
    row.categories = computeCategories({
      hasRoster: roster !== undefined,
      hasLedger: ledger !== undefined,
      declaredPrincipal: row.declared_principal,
      bookPrincipal: row.book_principal,
      bookInterest: row.book_interest,
      recalcInterest: calc ? num(calc.total_interest) : null,
      hasSubmission: submission !== undefined,
      hasContractAttachment: attachments.some((a) => a.attachment_type === "contract"),
    });
    rows.push(row);
  }
  rows.sort((a, b) => a.identity_code.localeCompare(b.identity_code, "zh-Hans-CN"));
  return rows;
}

// ── 直连读写 ──────────────────────────────────────────────────────────────

export async function loadDistributionReconRows(conn: Pick<SurrealConn, "query">): Promise<ReconRow[]> {
  const [roster, submissions, decisions, calculations] = await Promise.all([
    conn.query<RosterInput>("SELECT id, name, identity_code FROM creditor_roster WHERE employee_claim_id = NONE; /* redact */"),
    conn.query<SubmissionInput>(`SELECT id, roster_id, identity_code, principal, fixed_interest, penalty, claim_items,
      status, portal_stage FROM claim_submission WHERE status != 'draft'; /* redact */`),
    conn.query<DecisionInput>(`SELECT submission_id, version, confirmed_principal, confirmed_interest,
      confirmed_penalty, unconfirmed_amount, item_decisions FROM claim_decision; /* redact */`),
    conn.query<InterestCalculationRow>(`SELECT submission_id, total_interest, penalty_amount, calculated_at
      FROM interest_calculation; /* redact */`),
  ]);
  return assembleReconciliation({ roster, submissions, decisions, calculations, ledger: [], attachments: [] });
}

export async function loadReconciliation(conn: SurrealConn): Promise<{
  rows: ReconRow[];
  findings: ReconFinding[];
  supplements: ClaimSupplement[];
  objections: ReconObjection[];
  followUp: Map<string, ClaimFollowUp>;
  decisionDrafts: PendingClaimDecision[];
  transfers: ClaimTransferRecord[];
  requirePartnerApproval: boolean;
  currencyCode?: string;
}> {
  const [roster, ledger, submissions, calculations, attachments, findings, supplements, tokens,
    decisions, objections, decisionDrafts, transfers, [caseRecord]] = await Promise.all([
    conn.query<RosterInput>(`SELECT id, identity_code, name, subject_type, contact_name, contact_channel, transfer_identity_pending
      FROM creditor_roster WHERE employee_claim_id = NONE; /* redact */`),
    conn.query<LedgerInput>(`SELECT id, identity_code, principal, book_interest FROM enterprise_ledger;`),
    conn.query<SubmissionInput>(
      `SELECT id, roster_id, identity_code, principal, fixed_interest, penalty, claim_items,
              interest_start, interest_end, interest_method, status, portal_stage,
              (SELECT VALUE outcome FROM claim_paper_check WHERE submission_id=$parent.id LIMIT 1)[0] AS paper_check,
              paper_received, paper_zone, paper_review, submitted_at, created_at, manager_note, is_late_supplement, supplement_fee_status, supplement_fee_note
       FROM claim_submission;`,
    ),
    conn.query<InterestCalculationRow>(
      `SELECT id, submission_id, rule_version, inputs, segments,
              days_total, total_interest, penalty_amount, total_amount, calculated_at
       FROM interest_calculation;`,
    ),
    conn.query<AttachmentInput>(
      `SELECT id, submission_id, attachment_type, file_name, content_type, byte_size, uploaded_at
       FROM claim_attachment ORDER BY uploaded_at ASC, id ASC;`,
    ),
    conn.query<ReconFinding>(
      `SELECT id, identity_code, categories, manager_note, state, linked_submission_id, updated_by, updated_at
       FROM reconciliation_finding;`,
    ),
    conn.query<ClaimSupplement>(
      `SELECT id, submission_id, direction, body, actor, created_at, due_at, request_id, attachment_ids
       FROM claim_supplement
       ORDER BY created_at ASC, id ASC;`,
    ),
    conn.query<ClaimFollowUpToken>(`SELECT roster_id, status, opened_at FROM claim_access_token WHERE status = "active";`),
    conn.query<DecisionInput>(
      `SELECT id, submission_id, version, confirmed_principal, confirmed_interest,
              confirmed_penalty, unconfirmed_amount, reason, published_at,
              item_decisions, temporary_voting_weight, temporary_voting_note, drafted_by, approved_by, approved_at
       FROM claim_decision;`,
    ),
    conn.query<ReconObjection>(
      `SELECT id, target_submission_id, objector_name, kind, grounds, requested_amount,
          status, manager_reply, lawsuit_case_no, created_at, replied_at
       FROM claim_objection ORDER BY created_at DESC, id DESC;`,
    ),
    conn.query<PendingClaimDecision>(`SELECT *
      FROM claim_decision_draft WHERE status != "approved"; /* redact */`),
    conn.query<ClaimTransferRecord>(`SELECT created_at, roster_id, original_creditor_name, original_identity_code, transferee_name, transfer_amount, notice_date, note
      FROM claim_transfer_record ORDER BY created_at DESC; /* redact */`),
    conn.query<{ require_partner_approval?: boolean; currency_code?: string }>("SELECT require_partner_approval, currency_code FROM bankruptcy_case:current;"),
  ]);
  return {
    rows: assembleReconciliation({ roster, ledger, submissions, calculations, attachments, decisions, transfers }),
    findings,
    supplements,
    objections,
    decisionDrafts,
    transfers,
    requirePartnerApproval: caseRecord?.require_partner_approval === true,
    currencyCode: caseRecord?.currency_code,
    followUp: buildClaimFollowUp({ submissions, tokens, supplements, now: Date.now() }),
  };
}

export type FindingPatch = {
  identity_code: string;
  categories: ReconCategory[];
  manager_note: string | null;
  state: "open" | "waiting_creditor" | "resolved";
  linked_submission_id?: string | null;
  updated_by: string | null;
};

/** 保存/更新某债权人的差异结论（identity_code 唯一，UPSERT 语义）。 */
export async function saveFinding(conn: SurrealConn, patch: FindingPatch): Promise<void> {
  await conn.query(
    `INSERT INTO reconciliation_finding {
       identity_code: $identityCode,
       categories: $categories,
       manager_note: $managerNote,
       state: $state,
       linked_submission_id: $linkedSubmissionId,
       updated_by: $updatedBy
     }
     ON DUPLICATE KEY UPDATE
       categories = $categories,
       manager_note = $managerNote,
       state = $state,
       linked_submission_id = $linkedSubmissionId,
       updated_by = $updatedBy,
       updated_at = time::now();`,
    {
      identityCode: patch.identity_code,
      categories: patch.categories,
      managerNote: patch.manager_note === null ? undefined : patch.manager_note,
      state: patch.state,
      linkedSubmissionId: patch.linked_submission_id
        ? new StringRecordId(patch.linked_submission_id)
        : undefined,
      updatedBy: patch.updated_by === null ? undefined : patch.updated_by,
    },
  );
}

/** 管理人向债权人发出补充要求（追加式，不可改删）。 */
export async function sendSupplementRequest(
  conn: SurrealConn,
  input: { submission_id: string; body: string; actor: string; dueAt?: string; templateKey?: string },
): Promise<{ id: string }> {
  const body = input.body.trim();
  if (body.length === 0 || body.length > 4000) {
    throw new Error("补充要求需为 1–4000 字");
  }
  if (input.dueAt && !Number.isFinite(Date.parse(input.dueAt))) {
    throw new Error("补正截止时间无效");
  }
  const created = await conn.createRecord<{ id: unknown }>("claim_supplement", {
    submission_id: new StringRecordId(input.submission_id),
    direction: "manager_request",
    body,
    actor: input.actor,
    created_at: new DateTime(new Date()),
    ...(input.dueAt ? { due_at: new DateTime(input.dueAt) } : {}),
    ...(input.templateKey ? { template_key: input.templateKey } : {}),
  });
  return { id: idStr(created.id) ?? "" };
}

export async function advanceClaimProgress(
  conn: SurrealConn,
  input: { submissionId: string; stage: "accepted" | "under_review" | "final"; actor: string },
): Promise<void> {
  const changed = await conn.query<{ id: unknown }>(
    `UPDATE $id SET portal_stage = $stage, portal_stage_by = $actor, updated_at = time::now() RETURN id;`,
    { id: new StringRecordId(input.submissionId), stage: input.stage, actor: input.actor },
  );
  if (changed.length !== 1) throw new Error("未能更新申报进度，请确认管理员权限");
}

export async function advanceClaimProgressBatch(
  conn: SurrealConn,
  input: { submissionIds: string[]; stage: "accepted" | "under_review"; actor: string },
): Promise<void> {
  const ids = [...new Set(input.submissionIds)].map((id) => new StringRecordId(id));
  if (!ids.length) throw new Error("请先勾选要推进的申报");
  const allowed = input.stage === "accepted" ? ["submitted"] : ["accepted", "needs_info"];
  await conn.transaction(async (tx) => {
    const changed = await tx.query(
      `UPDATE claim_submission SET portal_stage = $stage, portal_stage_by = $actor
       WHERE id INSIDE $ids AND (portal_stage ?? status) INSIDE $allowed RETURN id;`,
      { ids, stage: input.stage, actor: input.actor, allowed },
    );
    if (changed.length !== ids.length) throw new Error("部分申报状态已变更，整批未推进。请刷新后重试");
  }, { retryConflicts: true });
}

export type SupplementTemplate = { key: string; label: string; body: string };

export function loadSupplementTemplates(conn: SurrealConn): Promise<SupplementTemplate[]> {
  return conn.query<SupplementTemplate>("SELECT key, label, body FROM claim_supplement_template ORDER BY label;");
}

export async function saveSupplementTemplate(conn: SurrealConn, template: SupplementTemplate): Promise<void> {
  const label = template.label.trim();
  const body = template.body.trim();
  if (!label || label.length > 100 || !body || body.length > 4000) {
    throw new Error("请填写模板名称和正文");
  }
  const saved = await conn.query<SupplementTemplate>(
    `INSERT INTO claim_supplement_template { key: $key, label: $label, body: $body }
     ON DUPLICATE KEY UPDATE label = $input.label, body = $input.body RETURN key, label, body;`,
    { key: template.key, label, body },
  );
  if (saved.length !== 1) throw new Error("未能保存补正模板，请确认管理员权限");
}

export type ClaimDecisionDraft = {
  confirmedPrincipal: number | undefined;
  confirmedInterest: number | undefined;
  confirmedPenalty: number | undefined;
  unconfirmedAmount: number | undefined;
  reason: string;
  itemDecisions?: readonly ClaimItemDecision[];
  temporaryVotingWeight?: number;
  temporaryVotingNote?: string;
};

function validAmount(value: number | undefined): value is number {
  return typeof value === "number" && value >= 0 && Number.isSafeInteger(Math.round(value * 100));
}

function decisionFields(input: ClaimDecisionDraft) {
  const itemDecisions = input.itemDecisions?.map((item): ClaimItemDecision => {
    if (!Number.isSafeInteger(item.item_index) || item.item_index < 0 || !isClaimNature(item.nature)
      || ![item.confirmed_principal, item.confirmed_interest, item.confirmed_penalty, item.unconfirmed_amount].every(validAmount)) {
      throw new Error("每笔明细都需要有效的债权性质和非负金额");
    }
    const collateralTag = item.collateral_tag?.trim();
    const votingGroup = item.voting_group?.trim();
    return {
      item_index: item.item_index, title: item.title, nature: item.nature,
      confirmed_principal: roundCents(item.confirmed_principal),
      confirmed_interest: roundCents(item.confirmed_interest),
      confirmed_penalty: roundCents(item.confirmed_penalty),
      unconfirmed_amount: roundCents(item.unconfirmed_amount),
      ...(collateralTag && { collateral_tag: collateralTag }),
      ...(votingGroup && { voting_group: votingGroup }),
      ...(item.waived_priority && { waived_priority: true }),
    };
  });
  if (itemDecisions && (itemDecisions.length === 0 || new Set(itemDecisions.map((item) => item.item_index)).size !== itemDecisions.length)) {
    throw new Error("请逐笔填写所有申报明细");
  }
  const sum = (field: "confirmed_principal" | "confirmed_interest" | "confirmed_penalty" | "unconfirmed_amount") =>
    itemDecisions ? roundCents(itemDecisions.reduce((total, item) => total + item[field], 0)) : undefined;
  const confirmedPrincipal = sum("confirmed_principal") ?? input.confirmedPrincipal;
  const confirmedInterest = sum("confirmed_interest") ?? input.confirmedInterest;
  const confirmedPenalty = sum("confirmed_penalty") ?? input.confirmedPenalty;
  const unconfirmedAmount = sum("unconfirmed_amount") ?? input.unconfirmedAmount;
  const reason = input.reason.trim();
  const temporaryVotingNote = input.temporaryVotingNote?.trim();
  const temporaryVotingWeight = input.temporaryVotingWeight;
  if (![confirmedPrincipal, confirmedInterest, confirmedPenalty, unconfirmedAmount].every(validAmount)
    || (temporaryVotingWeight !== undefined && !validAmount(temporaryVotingWeight))
    || (temporaryVotingNote && temporaryVotingNote.length > 4000) || !reason || reason.length > 4000) {
    throw new Error("请填写非负金额和对外理由");
  }
  return {
    confirmed_principal: roundCents(confirmedPrincipal!), confirmed_interest: roundCents(confirmedInterest!),
    confirmed_penalty: roundCents(confirmedPenalty!), unconfirmed_amount: roundCents(unconfirmedAmount!),
    reason, item_decisions: itemDecisions,
    temporary_voting_weight: temporaryVotingWeight === undefined ? undefined : roundCents(temporaryVotingWeight),
    temporary_voting_note: temporaryVotingNote || undefined,
  };
}

async function nextDecisionVersion(conn: Pick<SurrealConn, "query">, submission: StringRecordId): Promise<number> {
  const [latest] = await conn.query<{ version: number }>(
    "SELECT version FROM claim_decision WHERE submission_id = $submission ORDER BY version DESC LIMIT 1;",
    { submission },
  );
  return (latest?.version ?? 0) + 1;
}

export async function publishClaimDecision(
  conn: Pick<SurrealConn, "query">,
  submissionId: string,
  input: ClaimDecisionDraft,
): Promise<void> {
  const submission = new StringRecordId(submissionId);
  const data = { ...decisionFields(input), submission_id: submission, version: await nextDecisionVersion(conn, submission) };
  const [created] = await conn.query("CREATE claim_decision CONTENT $data RETURN id; /* redact */", { data });
  if (!created) throw new Error("未能发布结论，请确认管理员权限");
}

export type PendingClaimDecision = Omit<ReconDecision, "published_at"> & {
  id: unknown;
  submission_id: unknown;
  status: "pending_approval" | "returned";
  drafted_by: string;
  review_comment?: string;
  updated_at: DateTime;
};

export function sameRecordActor(left: string | undefined, right: string | undefined): boolean {
  const normalize = (value: string | undefined) => (value ?? "").replace(/[`⟨⟩]/gu, "").trim();
  const a = normalize(left);
  const b = normalize(right);
  return a.length > 0 && a === b;
}

export async function submitClaimDecisionDraft(
  conn: Pick<SurrealConn, "query">, submissionId: string, input: ClaimDecisionDraft, _actorId?: string,
): Promise<void> {
  const submission = new StringRecordId(submissionId);
  const [version, [current]] = await Promise.all([
    nextDecisionVersion(conn, submission),
    conn.query<{ updated_at: DateTime; actor: string }>(
      "SELECT updated_at, <string>fn::current_user() AS actor FROM $submission;",
      { submission },
    ),
  ]);
  if (!current || !current.actor) throw new Error("未能读取申报，请刷新后重试");
  const data = {
    ...decisionFields(input), submission_id: submission, version, submission_updated_at: current.updated_at,
    status: "pending_approval", drafted_by: current.actor,
  };
  const [saved] = await conn.query(`
    INSERT INTO claim_decision_draft $data ON DUPLICATE KEY UPDATE
      submission_updated_at = $data.submission_updated_at, confirmed_principal = $data.confirmed_principal, confirmed_interest = $data.confirmed_interest,
      confirmed_penalty = $data.confirmed_penalty, unconfirmed_amount = $data.unconfirmed_amount,
      reason = $data.reason, item_decisions = $data.item_decisions, temporary_voting_weight = $data.temporary_voting_weight,
      temporary_voting_note = $data.temporary_voting_note, drafted_by = $data.drafted_by,
      status = "pending_approval", review_comment = NONE, reviewed_by = NONE, reviewed_at = NONE
    RETURN id; /* redact */`, { data });
  if (!saved) throw new Error("未能提交拟稿，请刷新后重试");
}

export async function reviewClaimDecisionDraft(
  conn: Pick<SurrealConn, "query">, draft: PendingClaimDecision, status: "approved" | "returned", comment: string,
): Promise<void> {
  const note = comment.trim();
  if (note.length > 4000 || (status === "returned" && !note)) throw new Error("请填写退回意见");
  const [saved] = await conn.query(`UPDATE $id SET status = $status, review_comment = $note,
    reviewed_by = <string>fn::current_user(), reviewed_at = time::now()
    WHERE status = "pending_approval" AND updated_at = $updated RETURN id; /* redact */`, {
    id: new StringRecordId(String(draft.id)), status, note: note || undefined, updated: draft.updated_at,
  });
  if (!saved) throw new Error("未能复核拟稿，拟稿可能已修改，请刷新后重试");
}

export async function saveSupplementFee(
  conn: Pick<SurrealConn, "query">, submissionId: string, status: SupplementFeeStatus, note: string,
): Promise<void> {
  const [saved] = await conn.query(`UPDATE $id SET supplement_fee_status = $status, supplement_fee_note = $note
    WHERE is_late_supplement = true RETURN id; /* redact */`, {
    id: new StringRecordId(submissionId), status, note: note.trim() || undefined,
  });
  if (!saved) throw new Error("未能登记审查费，请确认申报已标为逾期补充申报");
}

export type ClaimTransferRecord = {
  roster_id: unknown;
  original_creditor_name: string;
  original_identity_code: string;
  transferee_name: string;
  transfer_amount: number;
  notice_date: string;
  note?: string;
};

export async function registerClaimTransfer(
  conn: Pick<SurrealConn, "query">, row: ReconRow,
  input: { name: string; subjectType: "enterprise" | "person"; identityCode: string; amount: number | undefined; noticeDate: string; note: string },
): Promise<void> {
  const name = input.name.trim();
  const identityCode = input.identityCode.trim();
  const amount = input.amount;
  const date = new Date(`${input.noticeDate}T00:00:00Z`);
  if (!row.roster_id || !row.name || !name || name.length > 512 || identityCode.length > 128
    || !validAmount(amount) || roundCents(amount) <= 0 || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== input.noticeDate) {
    throw new Error("请核对受让人名称、转让金额和通知日期");
  }
  const [saved] = await conn.query("CREATE claim_transfer_record CONTENT $data RETURN id; /* redact */", {
    data: {
      roster_id: new StringRecordId(row.roster_id),
      submission_id: row.submission_id ? new StringRecordId(row.submission_id) : undefined,
      original_creditor_name: row.name, transferee_name: name, transferee_subject_type: input.subjectType,
      transferee_identity_code: identityCode || undefined,
      transfer_amount: roundCents(amount), notice_date: input.noticeDate, note: input.note.trim() || undefined,
    },
  });
  if (!saved) throw new Error("未能登记债权转让，请确认管理员权限");
}

export async function bindTransferredCreditor(
  conn: Pick<SurrealConn, "query">, rosterId: string, identityCode: string,
): Promise<void> {
  const code = identityCode.trim();
  if (!code || code.length > 128) throw new Error("请填写受让人的识别码");
  const [saved] = await conn.query(`
    UPDATE $roster SET identity_code = $code, transfer_identity_pending = false, change_source = "review"
    WHERE transfer_identity_pending = true RETURN id; /* redact */`, { roster: new StringRecordId(rosterId), code });
  if (!saved) throw new Error("未能绑定受让人，请刷新名册后重试");
}

export async function reviewClaimObjection(
  conn: SurrealConn,
  objection: ReconObjection,
  input: {
    status: Exclude<ClaimObjectionStatus, "pending">;
    reply: string;
    lawsuitCaseNo?: string;
    decision?: ClaimDecisionDraft;
  },
): Promise<void> {
  const id = idStr(objection.id);
  const submissionId = idStr(objection.target_submission_id);
  const reply = input.reply.trim();
  const lawsuitCaseNo = input.lawsuitCaseNo?.trim() || objection.lawsuit_case_no;
  if (!id || !submissionId
    || ((input.status === "upheld" || input.status === "adjusted") && !reply) || reply.length > 4000
    || (input.status === "litigation_pending" && !lawsuitCaseNo) || (lawsuitCaseNo && lawsuitCaseNo.length > 256)) {
    throw new Error("请核对对外答复与确权诉讼案号");
  }
  await conn.transaction(async (tx) => {
    if (input.status === "adjusted" && input.decision) {
      await publishClaimDecision(tx, submissionId, input.decision);
    }
    const reviewed = await tx.query(
      `UPDATE $id SET status = $status, manager_reply = $reply, lawsuit_case_no = $lawsuit, replied_at = time::now()
       WHERE target_submission_id = $submission AND status = $previous RETURN id; /* redact */`,
      {
        id: new StringRecordId(id), submission: new StringRecordId(submissionId), previous: objection.status,
        status: input.status, reply: reply || undefined, lawsuit: lawsuitCaseNo,
      },
    );
    if (reviewed.length !== 1) throw new Error("异议已更新，请刷新后重试");
  }, { retryConflicts: true });
}

export function canConfirmClaim(row: ReconRow, openObjectionTargets: ReadonlySet<string>): boolean {
  return row.submission_id !== null && row.portal_stage === "decision_published"
    && row.latest_decision !== null && !openObjectionTargets.has(row.submission_id);
}

export function openClaimObjectionTargets(objections: readonly ReconObjection[]): Set<string> {
  return new Set(objections
    .filter((row) => OPEN_CLAIM_OBJECTION_STATUSES.some((status) => status === row.status))
    .flatMap((row) => {
      const id = idStr(row.target_submission_id);
      return id ? [id] : [];
    }));
}

export async function registerClaimsConfirmation(
  conn: SurrealConn,
  ruling: Pick<CourtRulingInput, "ruling_number" | "ruled_at" | "summary">,
  rows: readonly ReconRow[],
): Promise<void> {
  const submissionIds = rows.flatMap((row) => row.submission_id ? [row.submission_id] : []);
  if (!submissionIds.length || rows.some((row) => !row.submission_id || !row.latest_decision)) {
    throw new Error("请勾选已有审查结论的无异议申报");
  }
  await conn.transaction(async (tx) => {
    const decisions = await tx.query<{ submission_id: unknown; version: number }>(
      "SELECT submission_id, version FROM claim_decision WHERE submission_id INSIDE $ids ORDER BY version ASC;",
      { ids: submissionIds.map((id) => new StringRecordId(id)) },
    );
    const latest = new Map(decisions.map((decision) => [idStr(decision.submission_id), decision.version]));
    if (rows.some((row) => latest.get(row.submission_id) !== row.latest_decision?.version)) {
      throw new Error("审查结论已有新版本，请刷新并重新生成《无异议债权表》");
    }
    await saveCourtRuling(tx, { ...ruling, ruling_type: "claims_confirmation", submission_ids: submissionIds });
  }, { retryConflicts: true });
}

export function buildUndisputedClaimsCsv(rows: readonly ReconRow[]): string {
  const columns = ["申报回执", "债权人", "识别码尾号", "债权性质", "确认本金", "确认利息", "确认违约金", "不予确认金额", "结论版本", "逾期补充申报"];
  const lines = rows.flatMap((row) => {
    const decision = row.latest_decision;
    if (!decision || !row.submission_id) return [];
    const natures = decision.item_decisions?.map((item) => item.nature) ?? row.claim_items.map((item) => item.nature);
    const labels = [...new Set(natures.map((nature) => CLAIM_NATURE_LABELS[nature ?? "ordinary"]))];
    return [[claimReceiptNo(row.submission_id), row.name, claimIdentityHint(row.identity_code), labels.join("、") || CLAIM_NATURE_LABELS.ordinary,
      money(decision.confirmed_principal), money(decision.confirmed_interest), money(decision.confirmed_penalty),
      money(decision.unconfirmed_amount), decision.version, row.is_late_supplement ? "是" : "否"]];
  });
  return [columns, ...lines].map((row) => row.map(claimCsvCell).join(",")).join("\r\n");
}

// ── CSV 导出 ────────────────────────────────────────────────────────────────

export function paperCheckLabel(check: PaperCheckOutcome = "legacy"): string {
  return { legacy: "未记录第二人复核", verified: "已由第二人复核", exception: "未经第二人复核", pending: "待第二人复核" }[check];
}

const CSV_HEADER = [
  "识别码", "债权人名称", "主体类型",
  "申报本金", "申报违约金", "申报状态",
  "账面本金", "账面利息",
  "重算利息", "重算违约金", "重算合计", "规则版本",
  "差异类别", "结论状态", "管理人结论",
];

function money(value: number | null): string {
  return value === null ? "" : value.toFixed(2);
}

export async function buildClaimCorrespondenceCsv(conn: SurrealConn, submissionId?: string): Promise<string> {
  const scope = submissionId ? " WHERE submission_id = $submission" : "";
  const objectionScope = submissionId ? " WHERE target_submission_id = $submission" : "";
  const params = submissionId ? { submission: new StringRecordId(submissionId) } : undefined;
  const creditorFields = "submission_id.identity_code AS identity_code, submission_id.roster_id.name AS name";
  const [supplements, decisions, objections] = await Promise.all([
    conn.query<ClaimSupplement & { identity_code: string; name: string; attachment_names?: string[] }>(
      `SELECT ${creditorFields}, id, direction, body, created_at, due_at, request_id,
        attachment_ids.file_name AS attachment_names FROM claim_supplement${scope}
        ORDER BY created_at ASC, id ASC;`, params,
    ),
    conn.query<{
      identity_code: string; name: string; id: unknown; published_at: unknown; version: number; reason: string;
      confirmed_principal: number; confirmed_interest: number; confirmed_penalty: number; unconfirmed_amount: number;
    }>(`SELECT ${creditorFields}, id, published_at, version, reason, confirmed_principal, confirmed_interest,
        confirmed_penalty, unconfirmed_amount FROM claim_decision${scope} ORDER BY published_at ASC, id ASC;`, params),
    conn.query<ReconObjection & { identity_code?: string; name?: string }>(
      `SELECT target_submission_id.identity_code AS identity_code, target_submission_id.roster_id.name AS name,
        id, target_submission_id, objector_name, kind, grounds, requested_amount, status,
        manager_reply, lawsuit_case_no, created_at, replied_at FROM claim_objection${objectionScope}
        ORDER BY created_at ASC, id ASC; /* redact */`, params,
    ),
  ]);
  const eventTime = (value: unknown) => {
    if (!value) return null;
    return localTimestamp(value instanceof DateTime ? value.toDate() : idStr(value));
  };
  const objectionHeaders = ["关联申报", "异议类型", "异议提出人", "异议状态", "争议请求金额",
    "管理人回复", "复核时间", "关联诉讼案号"];
  const emptyObjectionCells = objectionHeaders.map(() => null);
  const lines = [
    ["识别码", "债权人名称", "时间", "类型", "记录", "关联补正请求", "截止时间", "关联附件",
      "结论版本", "确认本金", "确认利息", "确认违约金", "未确认金额", "正文或理由", ...objectionHeaders],
    ...supplements.map((row) => [row.identity_code, row.name, eventTime(row.created_at),
      row.direction === "manager_request" ? "补正要求" : "补正回复",
      idStr(row.id), idStr(row.request_id), eventTime(row.due_at), row.attachment_names?.join("；"),
      null, null, null, null, null, row.body, ...emptyObjectionCells]),
    ...decisions.map((row) => [row.identity_code, row.name, eventTime(row.published_at), "审查结论",
      idStr(row.id), null, null, null, row.version, row.confirmed_principal, row.confirmed_interest,
      row.confirmed_penalty, row.unconfirmed_amount, row.reason, ...emptyObjectionCells]),
    ...objections.map((row) => [row.identity_code, row.name, eventTime(row.created_at), "异议",
      idStr(row.id), null, null, null, null, null, null, null, null, row.grounds,
      idStr(row.target_submission_id), row.kind === "self" ? "本人异议" : "他户异议", row.objector_name,
      CLAIM_OBJECTION_STATUS_LABELS[row.status], row.requested_amount, row.manager_reply, eventTime(row.replied_at), row.lawsuit_case_no]),
  ];
  return "\uFEFF" + lines.map((row) => row.map(claimCsvCell).join(",")).join("\r\n") + "\r\n";
}

/** 导出对账结果 CSV（UTF-8 BOM，Excel 可直接打开；行数 = 债权人行数）。 */
export function buildReconciliationCsv(
  rows: ReconRow[],
  findings: ReconFinding[],
): string {
  const findingByCode = new Map<string, ReconFinding>();
  for (const f of findings) {
    const code = text(f.identity_code);
    if (code) findingByCode.set(code, f);
  }
  const hasPaper = rows.some(row => row.paper);
  const lines = [(hasPaper ? [...CSV_HEADER, "代录内容独立复核"] : CSV_HEADER).map(claimCsvCell).join(",")];
  for (const row of rows) {
    const finding = findingByCode.get(row.identity_code);
    const calc = row.calculation;
    const findingState = text(finding?.state);
    lines.push([
      claimCsvCell(row.identity_code),
      claimCsvCell(row.name),
      claimCsvCell(row.subject_type),
      money(row.declared_principal),
      money(row.declared_penalty),
      claimCsvCell(row.declared_status),
      money(row.book_principal),
      money(row.book_interest),
      money(calc ? num(calc.total_interest) : null),
      money(calc ? num(calc.penalty_amount) : null),
      money(calc ? num(calc.total_amount) : null),
      claimCsvCell(calc?.rule_version),
      claimCsvCell(row.categories.map((c) => RECON_CATEGORY_LABELS[c]).join("；")),
      claimCsvCell(findingState === null ? null : FINDING_STATE_LABELS[findingState] ?? findingState),
      claimCsvCell(text(finding?.manager_note)),
      ...(hasPaper ? [claimCsvCell(row.paper ? paperCheckLabel(row.paper.check) : null)] : []),
    ].join(","));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}
