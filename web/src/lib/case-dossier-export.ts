import { localTimestamp } from "./local-time";
import {
  BANKRUPTCY_DEADLINE_STATUS_LABELS, bankruptcyCalendarDate, evaluateBankruptcyDeadlines, loadBankruptcyDeadlineFacts,
} from "@surreal-ck/shared/bankruptcy-deadlines";
import { centsToYuan, DISTRIBUTION_DISPOSITION_LABELS, toCents } from "@surreal-ck/shared/claims-distribution";
import {
  CLAIM_OBJECTION_STATUS_LABELS, CLAIM_PROGRESS_LABELS, EMPLOYEE_CLAIM_PUBLICITY_LABELS, OPEN_CLAIM_OBJECTION_STATUSES,
  SUPPLEMENT_FEE_STATUS_LABELS, claimReceiptNo, publicClaimStage,
  type PaperCheckOutcome, type ClaimObjectionKind, type ClaimObjectionStatus, type ClaimProgressStage, type SupplementFeeStatus,
} from "@surreal-ck/shared/claims-portal";
import { REORG_VOTING_GROUP_LABELS } from "@surreal-ck/shared/roster-polls";
import type { DateTime, RecordId } from "surrealdb";
import {
  CASE_PROCEDURE_LABELS, COURT_RULING_LABELS, listCourtRulings, loadBankruptcyCase,
  type CourtRuling, type EmployeeClaim, type ProcedureConversion,
} from "./bankruptcy-case";
import { PAYOUT_STATUS_LABELS, type DistributionBatchItem } from "./distribution-execution";
import { paperCheckLabel } from "./claims-reconcile";
import { downloadFile } from "./download-file";
import {
  ESTATE_ASSET_CATEGORIES, ESTATE_ASSET_STATUSES, ESTATE_EXPENSE_KINDS, listEstateAssets, listEstateExpenses,
  type EstateAsset, type EstateExpense,
} from "./estate-ledger";
import {
  effectiveReorgMilestoneStatus, loadReorgExecution, REORG_DEPOSIT_DISPOSITIONS, REORG_INVESTOR_ROLES, REORG_INVESTOR_STATUSES,
  REORG_MILESTONE_STATUSES, summarizeReorgExecution, type ReorgInvestor,
} from "./reorg-execution";
import type { SurrealConn } from "./surreal";

type DossierEmployee = Pick<EmployeeClaim, "employee_name" | "wage_amount" | "compensation_amount" | "total_amount" | "publicity_status">;
type DossierApproval = { drafted_by?: string; approved_by?: string; approved_at?: DateTime; approval_draft_id?: RecordId };
type DossierClaim = {
  paper_received?: string;
  paper_check?: PaperCheckOutcome;
  id: RecordId;
  creditor_name?: string;
  status: string;
  portal_stage?: ClaimProgressStage;
  is_late_supplement?: boolean;
  supplement_fee_status?: SupplementFeeStatus;
  decision?: DossierApproval & {
    version: number; confirmed_principal: number; confirmed_interest: number; confirmed_penalty: number; unconfirmed_amount: number;
  };
  draft?: { version: number; status: "pending_approval" | "approved" | "returned" };
  transfers: { original_creditor_name: string; transferee_name: string; notice_date: string }[];
};
type DossierDistribution = Pick<DistributionBatchItem,
  "batch_name" | "line_no" | "parent_batch_name" | "creditor_name" | "identity_hint" | "priority_tier" | "confirmed_amount"
  | "allocated_amount" | "disposition" | "is_disputed_reserve" | "payout_status" | "receipt_no" | "escrow_receipt_no" | "judgment_note" | "updated_at">
  & { ruling_number?: string };
type DossierObjection = {
  kind: ClaimObjectionKind; status: ClaimObjectionStatus; requested_amount?: number; lawsuit_case_no?: string; replied_at?: DateTime;
};
type DossierMeeting = {
  title: string; status: "open" | "closed"; scheduled_at: DateTime; ended_at?: DateTime; archived_at?: DateTime;
  archived_count: number; has_attendance_sheet: boolean; has_vote_sheet: boolean;
};
type DossierNote = { title: string; started_at: DateTime; summary?: string };

export type AuditItem = { key: string; label: string; status: "pass" | "warn"; summary: string };

export type CaseDossierAuditFacts = {
  claims: readonly (Pick<DossierClaim, "status" | "portal_stage"> & { decision?: DossierApproval })[];
  pendingApprovalDrafts: number;
  requirePartnerApproval?: boolean;
  objections: readonly Pick<DossierObjection, "status" | "lawsuit_case_no">[];
  investors: readonly Pick<ReorgInvestor, "status" | "deposit_amount" | "deposit_disposition" | "deposit_disposition_amount" | "linked_estate_asset_id">[];
  assets: readonly Pick<EstateAsset, "id" | "category" | "status" | "realized_net_value">[];
  expenses: readonly Pick<EstateExpense, "paid" | "amount">[];
  distributions: readonly Pick<DossierDistribution, "batch_name" | "parent_batch_name" | "allocated_amount" | "disposition" | "payout_status">[];
  rulings: readonly Pick<CourtRuling, "ruling_type">[];
  markdownBody: string;
};

// 导出只读取所需业务列。自由文本可能被粘贴进身份证、统一社会信用代码或账户号码，渲染时统一脱敏。
type Cell = string | number | { amount: number; digits: number } | undefined | null;
const CREDIT_CODE = /(?<![a-z0-9])(?=[a-z0-9]{0,17}\d)[0-9a-hj-np-rtuwxy]{18}(?![a-z0-9])/giu;
const normalizeText = (value: string) => value.replace(/[^（）：；，]+/gu, (text) => text.normalize("NFKC")).replace(/\p{Cf}/gu, "");

function dossierCell(value: Cell): string {
  if (value === undefined || value === null || value === "") return "—";
  if (typeof value === "number") return String(value);
  if (typeof value === "object") return `¥${value.amount.toFixed(value.digits)}`;
  const mask = (text: string) => `〔尾号 ${text.replace(/[^a-z0-9]/giu, "").slice(-4)}〕`;
  return normalizeText(value)
    .replace(/((?:身份证(?:号码|号)?|证件号(?:码)?|护照(?:号码|号)?|银行账号|银行账户|银行卡号|收款账号|账号|帐户号码)\s*[:：]?\s*)(\d(?:[ \t-]*\d){4,}[xX]?(?![a-z0-9])|[a-z0-9][a-z0-9()（）-]{4,})/giu,
      (_, label: string, id: string) => label + mask(id))
    .replace(/(?<![a-z0-9])[a-z]\d{6}[(（][\da-z][)）]/giu, mask)
    .replace(/(?<![a-z0-9])[a-z]{1,2}\d{6,10}(?![a-z0-9])/giu, mask)
    .replace(CREDIT_CODE, mask)
    .replace(/(?<![a-z0-9])((?:PAY|ESC|REL|FORF)\d{0,7}-)(\d{8,}(?:-\d+)*)(?![a-z0-9])/giu,
      (_, prefix: string, receipt: string) => prefix + mask(receipt))
    .replace(/(?<!\d)(?:(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?)(?![\d-])|\d(?:[ \t-]?\d){7,}[xX]?)/gu,
      (token, date: string | undefined) => date ?? mask(token))
    .replace(/[\r\n\t\u2028\u2029]+/gu, " ")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\\|`*_[\]]/gu, "\\$&");
}

function table(headers: readonly string[], rows: readonly (readonly Cell[])[]): string[] {
  if (!rows.length) return ["暂无记录。", ""];
  const line = (cells: readonly Cell[]) => `| ${cells.map(dossierCell).join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line), ""];
}

const currency = (value?: number) => value === undefined ? "待登记" : `¥${value.toFixed(2)}`;
const money = (value?: number, digits = 2) => value === undefined ? "—" : { amount: value, digits };
const timestamp = (value?: DateTime) => localTimestamp(value?.toISOString());

function hasIndependentApproval(decision?: DossierApproval): boolean {
  return Boolean(decision?.drafted_by && decision.approved_by && decision.drafted_by !== decision.approved_by
    && decision.approved_at && decision.approval_draft_id);
}

function isOpenObjection(row: CaseDossierAuditFacts["objections"][number]): boolean {
  return OPEN_CLAIM_OBJECTION_STATUSES.some((status) => row.status === status);
}

function showsValidDecision(row: CaseDossierAuditFacts["claims"][number]): boolean {
  const stage = publicClaimStage(row.portal_stage, row.status);
  return Boolean(row.decision) || stage === "decision_published" || stage === "final";
}

function auditMoney(cents: bigint): string {
  const amount = cents < 0n ? -cents : cents;
  return `¥${cents < 0n ? "-" : ""}${(amount / 100n).toLocaleString("zh-CN")}.${String(amount % 100n).padStart(2, "0")}`;
}

export function evaluateCaseDossierAudit(facts: CaseDossierAuditFacts): AuditItem[] {
  const claims = facts.claims.filter((row) => row.status !== "draft");
  const undecided = claims.filter((row) => !showsValidDecision(row)).length;
  const unreviewed = facts.requirePartnerApproval
    ? claims.filter((row) => showsValidDecision(row) && !hasIndependentApproval(row.decision)).length : 0;
  const openObjections = facts.objections.filter(isOpenObjection);
  const openLawsuits = openObjections.filter((row) => row.status === "litigation_pending" || row.lawsuit_case_no).length;
  const assetsById = new Map(facts.assets.map((row) => [String(row.id), row]));
  const incompleteDeposits = facts.investors.filter((row) => {
    const disposition = row.deposit_disposition ?? "held";
    const asset = row.linked_estate_asset_id && assetsById.get(String(row.linked_estate_asset_id));
    if (disposition !== "forfeited_to_estate" && asset) return true;
    if (row.status !== "defaulted" || row.deposit_amount <= 0) return false;
    if (disposition === "held") return true;
    if (disposition !== "forfeited_to_estate") return false;
    const amount = toCents(row.deposit_disposition_amount ?? 0);
    return !asset || asset.category !== "cash" || asset.status !== "realized" || amount === 0 || amount !== toCents(asset.realized_net_value);
  }).length;

  const realized = facts.assets.reduce((sum, row) => row.status === "realized" ? sum + BigInt(toCents(row.realized_net_value)) : sum, 0n);
  const expenses = facts.expenses.reduce((sum, row) => row.paid ? sum + BigInt(toCents(row.amount)) : sum, 0n);
  let distributed = 0n;
  let returned = 0n;
  let supplemental = 0n;
  let escrowed = 0;
  const poolBalances = new Map<string, bigint>();
  for (const row of facts.distributions) {
    if (row.disposition === "subordinated_zero") continue;
    const cents = BigInt(toCents(row.allocated_amount));
    if (row.payout_status === "paid" || row.payout_status === "released" || row.payout_status === "escrowed") distributed += cents;
    if (row.payout_status === "escrowed") escrowed += 1;
    if (row.payout_status === "forfeited") {
      returned += cents;
      poolBalances.set(row.batch_name, (poolBalances.get(row.batch_name) ?? 0n) + cents);
    }
    const parent = row.parent_batch_name;
    if (parent) {
      supplemental += cents;
      poolBalances.set(parent, (poolBalances.get(parent) ?? 0n) - cents);
    }
  }
  const unmatchedPools = [...poolBalances.values()].filter((amount) => amount !== 0n).length;
  const diff = realized - expenses - distributed;
  const closure = facts.rulings.some((row) => row.ruling_type === "closure");
  const body = normalizeText(facts.markdownBody).replace(/¥-?\d[\d,]*\.\d{2,4}(?!\d)/gu, "");
  const hasIdentifier = /\d{15,}/u.test(body) || body.match(CREDIT_CODE) !== null;

  return [
    { key: "claim_review", label: "债权审查与四眼复核完备性",
      status: facts.pendingApprovalDrafts || undecided || unreviewed ? "warn" : "pass",
      summary: `待审批拟稿 ${facts.pendingApprovalDrafts} 笔，未形成有效结论 ${undecided} 笔${facts.requirePartnerApproval ? `，缺少独立复核 ${unreviewed} 笔` : ""}。` },
    { key: "disputes", label: "异议与确权诉讼结案完备性",
      status: openObjections.length || openLawsuits ? "warn" : "pass",
      summary: `未结异议 ${openObjections.length} 笔，未结诉讼 ${openLawsuits} 笔。` },
    { key: "investor_deposits", label: "战投履约保证金处置闭环",
      status: incompleteDeposits ? "warn" : "pass",
      summary: incompleteDeposits ? `${incompleteDeposits} 家投资人的处置、关联财产或同步金额待核对。` : "保证金处置及财产关联核对通过。" },
    { key: "distribution_balance", label: "变现净额扣除费用后与历次分配总额平账",
      status: facts.distributions.length && diff !== 0n ? "warn" : "pass",
      summary: facts.distributions.length
        ? `变现净额 ${auditMoney(realized)}，已付费用与报酬 ${auditMoney(expenses)}，已划付、解付及尚在提存合计 ${auditMoney(distributed)}，差额 ${auditMoney(diff)}。`
        : "尚无分配批次，待登记后核对。" },
    { key: "escrow_reconciliation", label: "提存双账出清与追加分配守恒",
      status: escrowed || unmatchedPools ? "warn" : "pass",
      summary: `尚在提存 ${escrowed} 行，已冲回 ${auditMoney(returned)}，已登记追加 ${auditMoney(supplemental)}，未平源批次 ${unmatchedPools} 个。` },
    { key: "closure_privacy", label: "核心结案裁定与隐私脱敏自检", status: closure && !hasIdentifier ? "pass" : "warn",
      summary: `${closure ? "已登记终结裁定" : "缺少终结裁定"}，${hasIdentifier ? "卷宗正文仍疑似含完整证件或账号" : "卷宗正文脱敏检查通过"}。` },
  ];
}

function conversionSnapshotSections(conversions: readonly ProcedureConversion[]): string[] {
  return conversions.flatMap(({ converted_at, ruling_number, reorg_snapshot: snapshot }) => {
    if (!snapshot) return [];
    const { group_summaries: groups, investor_deposits: deposits } = snapshot;
    return [
      "#### 重整程序历史表决与转换快照", "",
      ...table(["转换日期", "裁定文号", "冻结时间"], [[converted_at, ruling_number, localTimestamp(snapshot.captured_at)]]),
      ...table(["表决组", "名册户数", "金额"], groups.groups.map((row) =>
        [REORG_VOTING_GROUP_LABELS[row.group], row.creditor_count, money(row.total_amount, 4)])),
      ...table(["已公示职工债权笔数", "已公示职工债权金额"], [[groups.publicized_employee_claim_count, money(groups.publicized_employee_claim_amount)]]),
      ...table(["会议", "议题", "职代会决议文号", "同意人数", "同意金额", "非同意人数", "非同意金额"],
        snapshot.offline_employee_votes.map((row) => [row.meeting_title, row.poll_id, row.reference,
          row.approveCount, money(row.approveAmount), row.nonApproveCount, money(row.nonApproveAmount)])),
      ...table(["重整会议", "计划时间", "会议状态", "实际结束"], snapshot.meetings_summary.map((row) =>
        [row.title, localTimestamp(row.scheduled_at), row.status === "closed" ? "已闭会" : "未闭会", localTimestamp(row.ended_at)])),
      ...table(["投资人总家数", "保证金总额", "已登记罚没", "履约状态分布"], [[
        deposits.count, money(deposits.total_amount), money(deposits.forfeited_amount),
        Object.entries(deposits.status_counts).map(([status, count]) =>
          `${REORG_INVESTOR_STATUSES[status as keyof typeof REORG_INVESTOR_STATUSES]} ${count} 家`).join("、"),
      ]]),
      ...table(["投资人", "履约状态", "保证金", "保证金处置方式", "处置金额", "关联破产财产", "处置依据"], deposits.entries.map((row) =>
        [row.investor_name, REORG_INVESTOR_STATUSES[row.status], money(row.deposit_amount), REORG_DEPOSIT_DISPOSITIONS[row.deposit_disposition],
          money(row.deposit_disposition_amount), row.linked_estate_asset_id, row.deposit_disposition_note])),
    ];
  });
}

function claimReviewCells(row: DossierClaim, requirePartnerApproval?: boolean): Cell[] {
  const { decision, draft } = row;
  const receipt = claimReceiptNo(String(row.id), true)?.replace(/\*{4}(.+)$/u, "〔尾号 $1〕");
  const transferHistory = row.transfers.map((entry) => `${entry.original_creditor_name} → ${entry.transferee_name}（通知 ${entry.notice_date}）`).join("；");
  const review = hasIndependentApproval(decision) ? "已四眼复核" : decision
    ? (requirePartnerApproval ? "缺少独立复核" : "直接签发") : "待签发";
  const pendingReview = draft && draft.version > (decision?.version ?? 0) && draft.status !== "approved"
    ? `，第 ${draft.version} 版${draft.status === "returned" ? "复核退回" : "待审批"}` : "";
  const confirmed = decision && centsToYuan(toCents(decision.confirmed_principal)
    + toCents(decision.confirmed_interest) + toCents(decision.confirmed_penalty));
  return [receipt, row.creditor_name, transferHistory, decision?.version, review + pendingReview, money(confirmed),
    money(decision?.unconfirmed_amount), row.supplement_fee_status ? SUPPLEMENT_FEE_STATUS_LABELS[row.supplement_fee_status]
      : row.is_late_supplement ? "待登记" : "—", row.paper_received ? paperCheckLabel(row.paper_check) : undefined];
}

function distributionPayoutLabel(row: DossierDistribution): string {
  if (row.is_disputed_reserve || row.disposition === "escrow_litigation") {
    if (row.payout_status === "released") return "判后解付（已确认份额）";
    if (row.payout_status === "forfeited") return "第119条争议预留冲回追加池";
  }
  return PAYOUT_STATUS_LABELS[row.payout_status];
}

export async function buildCaseDossier(conn: Pick<SurrealConn, "query">, referenceDate = new Date()) {
  const [
    caseRecord, facts, rulings, employees, claims, [approvalDrafts], objections, meetings, notes, reorg, assets, expenses, distributions,
  ] = await Promise.all([
    loadBankruptcyCase(conn),
    loadBankruptcyDeadlineFacts(conn),
    listCourtRulings(conn),
    conn.query<DossierEmployee>(`SELECT employee_name, wage_amount, compensation_amount, total_amount, publicity_status
      FROM employee_claim WHERE publicity_status != 'draft' ORDER BY employee_name, id; /* redact */`),
    conn.query<DossierClaim>(`SELECT id, roster_id.name AS creditor_name, portal_stage, status, is_late_supplement, supplement_fee_status, paper_received,
      (SELECT VALUE outcome FROM claim_paper_check WHERE submission_id=$parent.id LIMIT 1)[0] AS paper_check,
      (SELECT version, confirmed_principal, confirmed_interest, confirmed_penalty, unconfirmed_amount,
        drafted_by, approved_by, approved_at, approval_draft_id FROM ONLY claim_decision
        WHERE submission_id = $parent.id ORDER BY version DESC LIMIT 1) AS decision,
      (SELECT version, status FROM ONLY claim_decision_draft WHERE submission_id = $parent.id ORDER BY version DESC LIMIT 1) AS draft,
      (SELECT original_creditor_name, transferee_name, notice_date, created_at, id FROM claim_transfer_record
        WHERE roster_id = $parent.roster_id ORDER BY created_at, id) AS transfers
      FROM claim_submission WHERE status != 'draft' ORDER BY id; /* redact */`),
    conn.query<{ total: number }>("SELECT count() AS total FROM claim_decision_draft WHERE status = 'pending_approval' GROUP ALL;"),
    conn.query<DossierObjection>(`SELECT kind, status, requested_amount, lawsuit_case_no, replied_at
      FROM claim_objection ORDER BY created_at, id; /* redact */`),
    conn.query<DossierMeeting>(`SELECT title, scheduled_at, ended_at, archived_at, status,
      array::len(roster_snapshot ?? []) AS archived_count, attendance_sheet != NONE AS has_attendance_sheet,
      vote_sheet != NONE AS has_vote_sheet FROM roster_meeting ORDER BY scheduled_at, id; /* redact */`),
    conn.query<DossierNote>(`SELECT title, started_at, minutes.summary AS summary
      FROM meeting_note WHERE kind = 'roster' AND minutes_status = 'ready' ORDER BY started_at, id; /* redact */`),
    loadReorgExecution(conn),
    listEstateAssets(conn),
    listEstateExpenses(conn),
    conn.query<DossierDistribution>(`SELECT batch_name, line_no, parent_batch_name, ruling_id.ruling_number AS ruling_number,
      creditor_name, identity_hint, priority_tier,
      confirmed_amount, allocated_amount, disposition, is_disputed_reserve, payout_status, receipt_no, escrow_receipt_no,
      judgment_note, updated_at FROM distribution_batch_item ORDER BY batch_name, line_no; /* redact */`),
  ]);
  if (!caseRecord) throw new Error("请先建立案件主档");
  const day = bankruptcyCalendarDate(referenceDate, facts?.timeZone);
  if (!day) throw new Error("请核对归档日期");
  const deadlines = facts ? evaluateBankruptcyDeadlines({ ...facts, referenceDate: day }) : [];
  const reorgTotals = summarizeReorgExecution(reorg.investors, reorg.milestones, day);
  const conversions = caseRecord.procedure_conversions ?? [];
  const assetsById = new Map(assets.map((row) => [String(row.id), row.asset_name]));
  const returnedReceipts = new Map<string, Set<string>>();
  for (const row of distributions) {
    if (row.payout_status !== "forfeited" || !row.receipt_no) continue;
    const receipts = returnedReceipts.get(row.batch_name) ?? new Set<string>();
    receipts.add(row.receipt_no);
    returnedReceipts.set(row.batch_name, receipts);
  }
  const claimsByStage = new Map<string, number>();
  for (const row of claims) {
    const stage = publicClaimStage(row.portal_stage, row.status);
    const label = stage ? CLAIM_PROGRESS_LABELS[stage] : "待审查";
    claimsByStage.set(label, (claimsByStage.get(label) ?? 0) + 1);
  }
  const openObjections = objections.filter(isOpenObjection);
  const lawsuits = objections.filter((row) => row.lawsuit_case_no);
  const closedLawsuits = lawsuits.filter((row) => !isOpenObjection(row));
  const lines = [
    "# 破产程序全案工作报告及电子卷宗归档目录", "",
    `归档时间 ${localTimestamp(referenceDate)} · 案件计算日期 ${day} (${facts?.timeZone ?? "Asia/Shanghai"})`, "",
    "## 一、案件主档", "",
    ...table(["事项", "登记内容"], [
      ["案件名称", caseRecord.case_name], ["法院案号", caseRecord.case_number], ["受理法院", caseRecord.court_name],
      ["债务人", caseRecord.debtor_name], ["管理人", caseRecord.administrator_name],
      ["当前程序", CASE_PROCEDURE_LABELS[caseRecord.procedure_type]], ["裁定受理日", caseRecord.acceptance_date],
      ["宣告破产日", caseRecord.bankruptcy_declared_at], ["终结裁定日期", bankruptcyCalendarDate(facts?.closureDate, facts?.timeZone)],
      ["法院核定管理人报酬", money(caseRecord.court_approved_remuneration)], ["逾期补充申报审查费标准（第 56 条）", caseRecord.supplement_fee_standard],
    ]),
    "### 程序转换", "",
    ...table(["日期", "原程序", "现程序", "裁定文号"], conversions.map((row) =>
      [row.converted_at, CASE_PROCEDURE_LABELS[row.from], CASE_PROCEDURE_LABELS[row.to], row.ruling_number])),
    ...conversionSnapshotSections(conversions),
    "## 二、法定时限状态", "",
    ...table(["条文", "事项", "期限", "状态", "计算依据"], deadlines.map((row) =>
      [row.article, row.label, row.dueDate, BANKRUPTCY_DEADLINE_STATUS_LABELS[row.status], row.basis])),
    "## 三、法院裁定目录", "",
    ...table(["日期", "类型", "文号", "摘要"], rulings.map((row) =>
      [row.ruled_at, COURT_RULING_LABELS[row.ruling_type], row.ruling_number, row.summary])),
    "## 四、职工债权公示清单", "",
    ...table(["职工", "工资", "补偿", "合计", "公示状态"], employees.map((row) =>
      [row.employee_name, money(row.wage_amount), money(row.compensation_amount), money(row.total_amount), EMPLOYEE_CLAIM_PUBLICITY_LABELS[row.publicity_status]])),
    "## 五、债权审查、异议与诉讼结案汇总", "",
    ...table(["审查阶段", "申报笔数"], [...claimsByStage]),
    `异议共 ${objections.length} 笔，其中未结 ${openObjections.length} 笔。已登记案号的诉讼 ${lawsuits.length} 笔，结案 ${closedLawsuits.length} 笔。`, "",
    ...table(["异议类别", "处理状态", "争议金额", "诉讼案号", "处理时间"], objections.map((row) =>
      [row.kind === "self" ? "本人异议" : "交叉异议", CLAIM_OBJECTION_STATUS_LABELS[row.status],
        money(row.requested_amount), row.lawsuit_case_no, timestamp(row.replied_at)])),
    "### 债权申报、转让溯源与签发审查明细表", "",
    ...table(["申报编号", "当前债权人", "受让溯源", "签发版本", "四眼复核状态", "确认总额", "未确认总额", "第 56 条审查费状态", "代录内容独立复核"],
      claims.map((row) => claimReviewCells(row, caseRecord.require_partner_approval))),
    "## 六、历次债权人会议归档", "",
    ...table(["会议名称", "计划召开", "结束", "归档", "归档名册人数", "出席表", "表决表"], meetings.map((row) =>
      [row.title, timestamp(row.scheduled_at), row.ended_at ? timestamp(row.ended_at) : row.status === "closed" ? "已关闭" : "未结束",
        row.archived_at ? timestamp(row.archived_at) : "待归档", row.archived_count, row.has_attendance_sheet ? "已登记" : "—",
        row.has_vote_sheet ? "已登记" : "—"])),
    "### 会议纪要摘要", "",
    ...table(["会议名称", "开始时间", "摘要"], notes.map((row) => [row.title, timestamp(row.started_at), row.summary])),
    "## 七、重整投资与计划执行监督", "",
    `计划实际清偿 ${currency(reorgTotals.repayment.actual)} / ${currency(reorgTotals.repayment.planned)}，总体履约进度 ${reorgTotals.repayment.pct?.toFixed(2) ?? "—"}${reorgTotals.repayment.pct === null ? "" : "%"}。`, "",
    ...table(["投资人", "类型", "承诺金额", "保证金", "已到位投资款", "状态", "保证金处置方式", "处置金额", "关联破产财产", "处置依据"], reorg.investors.map((row) =>
      [row.investor_name, REORG_INVESTOR_ROLES[row.investor_role], money(row.committed_amount), money(row.deposit_amount),
        money(row.paid_amount), REORG_INVESTOR_STATUSES[row.status], REORG_DEPOSIT_DISPOSITIONS[row.deposit_disposition ?? "held"],
        money(row.deposit_disposition_amount ?? 0), row.linked_estate_asset_id
          ? assetsById.get(String(row.linked_estate_asset_id)) ?? "关联财产已不存在" : undefined, row.deposit_disposition_note])),
    ...table(["分期", "组别", "到期日", "计划清偿", "实际清偿", "状态", "监督备注"], reorg.milestones.map((row) =>
      [row.installment_title, row.target_group, row.due_date, money(row.planned_amount), money(row.actual_paid_amount),
        REORG_MILESTONE_STATUSES[effectiveReorgMilestoneStatus(row, day)], row.supervision_note])),
    ...table(["监督期报告摘要"], [[reorg.report?.reorg_supervision_report]]),
    "## 八、财产及费用台账", "",
    ...table(["财产", "类别", "状态", "评估价值", "变现净额", "备注"], assets.map((row) =>
      [row.asset_name, ESTATE_ASSET_CATEGORIES[row.category], ESTATE_ASSET_STATUSES[row.status], money(row.appraisal_value),
        money(row.realized_net_value), row.note])),
    ...table(["费用", "类型", "金额", "状态", "备注"], expenses.map((row) =>
      [row.title, ESTATE_EXPENSE_KINDS[row.kind], money(row.amount), row.paid ? "已支付" : "未支付", row.note])),
    "## 九、历次分配与银行、提存回单清单", "",
    ...table(["批次", "行号", "认可裁定", "冲回来源批次", "债权人", "身份尾号", "清偿顺位", "计入金额", "分配额", "处置方式", "执行状态", "提存回单", "划付或冲回回单", "处置依据", "凭证溯源", "更新时间"],
      distributions.map((row) => {
        const receipts = row.parent_batch_name && returnedReceipts.get(row.parent_batch_name);
        const provenance = row.parent_batch_name && `冲回凭证溯源：${receipts ? [...receipts].join("、") : "未登记"}`;
        return [
          row.batch_name, row.line_no, row.ruling_number, row.parent_batch_name, row.creditor_name, row.identity_hint, row.priority_tier,
          money(row.confirmed_amount), money(row.allocated_amount),
          row.is_disputed_reserve ? "第119条争议差额预留提存" : DISTRIBUTION_DISPOSITION_LABELS[row.disposition],
          distributionPayoutLabel(row), row.escrow_receipt_no, row.receipt_no, row.judgment_note, provenance, timestamp(row.updated_at),
        ];
      })),
  ];
  const audit = evaluateCaseDossierAudit({
    claims, pendingApprovalDrafts: approvalDrafts?.total ?? 0, requirePartnerApproval: caseRecord.require_partner_approval,
    objections, investors: reorg.investors, assets, expenses, distributions, rulings, markdownBody: lines.join("\n"),
  });
  lines.push("## 十、全案账实勾稽与合规核验清单", "",
    ...table(["核验项目", "状态", "复核结果"], audit.map(({ label, status, summary }) =>
      [label, status === "pass" ? "通过" : "警示", summary])));
  return { fileName: "破产程序全案工作报告及电子卷宗归档目录.md", content: lines.join("\n"), audit };
}

export function downloadCaseDossier(file: Awaited<ReturnType<typeof buildCaseDossier>>) {
  downloadFile(new Blob([file.content], { type: "text/markdown;charset=utf-8" }), file.fileName);
}
