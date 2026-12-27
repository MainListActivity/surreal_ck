import { isWriteOutcomeUnconfirmed, WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { issueFromWriteCause, writeIssueText, type WriteIssue } from "./write-issue";
import { currentLocale } from "./i18n/locale";
import { notifyCapacityGaps } from "./quota/rejection";
import {
  allocateProRataCents,
  centsToYuan,
  DISTRIBUTION_CLAIM_NATURES,
  DISTRIBUTION_SHEET_COLUMNS,
  DISTRIBUTION_SHEET_LABEL,
  isDisputed,
  normalizeClaimNatureLabel,
  toCents,
  type ClaimsDistributionResult,
  type DistributionClaimInput,
  type DistributionClaimNature,
} from "@surreal-ck/shared/claims-distribution";
import { CLAIM_ATTACHMENT_LABELS, type ClaimItemDecision } from "@surreal-ck/shared/claims-portal";
import type { GridColumnDef } from "@surreal-ck/shared/dto";
import { buildEntityTableMemberPermissions } from "@surreal-ck/shared/entity-table-permissions";
import { buildSurrealFieldSchema, gridColumnToStoredDef } from "@surreal-ck/shared/field-schema";
import {
  computeEntityCapacityNeed,
  describeCapacityGaps,
  evaluateEntityCapacity,
  extractNativeQuotaError,
  mapQuotaFailure,
  type QuotaApiWorkspaceView,
} from "@surreal-ck/shared/native-quota";
import { buildRecordQuotaGuardSurql } from "@surreal-ck/shared/resource-quota";
import { ROSTER_REORG_SUMMARY_FIELD, ROSTER_VOTING_WEIGHT_FIELD } from "@surreal-ck/shared/roster-meeting-voting";
import { parseReorgGroupSummary } from "@surreal-ck/shared/roster-polls";
import { omitNullishSurrealFields } from "@surreal-ck/shared/surreal-values";
import { DateTime } from "surrealdb";
import type { ReconFinding, ReconRow } from "./claims-reconcile";
import { quotaExceededMessage } from "./quota/presentation";
import { recordIdentityEquals, toRecordId } from "./record-id";
import type { SurrealConn } from "./surreal";
import { describeWriteError } from "./workbook-data";

export type ClaimsReviewStatus = "待审查" | "审查中" | "已审定" | "部分审定" | "不予审定";

export type StoredSheetInfo = {
  id: unknown;
  workbook?: unknown;
  label?: string;
  table_name: string;
  column_defs?: Array<{ key: string; label?: string; field_type?: string }>;
  template_sheet_key?: string;
};

export type StoredWorkbookInfo = {
  id: unknown;
  name?: string;
  template?: unknown;
};

export type MultidimSyncOptions = {
  getWorkspaceQuotaView?: () => Promise<QuotaApiWorkspaceView | null>;
  generateKey?: () => string;
};

export type ClaimsMultidimSyncResult = {
  workbookId: string;
  creditorsSheetId: string;
  creditorsTableName: string;
  creditorsSheetLabel: string;
  claimsSheetId: string;
  claimsTableName: string;
  claimsSheetLabel: string;
  syncedCreditors: number;
  syncedClaims: number;
  createdSheetsCount: number;
};

export type DistributionSheetWriteResult = {
  workbookId: string;
  sheetId: string;
  tableName: string;
  sheetLabel: string;
  writtenRows: number;
  createdSheet: boolean;
};

const CREDITOR_REQUIRED_KEYS = ["creditor_name", "identity_number", ROSTER_VOTING_WEIGHT_FIELD] as const;
const CLAIM_REQUIRED_KEYS = [
  "creditor",
  "declared_amount",
  "claim_nature",
  "review_status",
  "reviewed_amount",
] as const;
const DISTRIBUTION_REQUIRED_KEYS = DISTRIBUTION_SHEET_COLUMNS.map((c) => c.key);

const REORG_GROUP_SUMMARY_COLUMN: GridColumnDef = {
  key: ROSTER_REORG_SUMMARY_FIELD, label: "重整表决组摘要", fieldType: "text",
};

const CREDITORS_SHEET_COLUMNS: GridColumnDef[] = [
  { key: "creditor_name", label: "债权人名称", fieldType: "text", required: true },
  { key: "identity_type", label: "证件类型", fieldType: "text", required: true },
  { key: "identity_number", label: "证件号码", fieldType: "text", required: true },
  { key: "contact_name", label: "联系人", fieldType: "text" },
  { key: "contact_phone", label: "联系方式", fieldType: "text" },
  { key: "address", label: "地址", fieldType: "text" },
  { key: ROSTER_VOTING_WEIGHT_FIELD, label: "表决权数额", fieldType: "decimal", constraints: { min: 0 } },
  REORG_GROUP_SUMMARY_COLUMN,
];

function buildClaimsSheetColumns(
  creditorsTableName: string,
  creditorsSheetId: string,
): GridColumnDef[] {
  return [
    {
      key: "creditor",
      label: "债权人",
      fieldType: "reference",
      required: true,
      referenceTable: creditorsTableName,
      referenceSheetId: creditorsSheetId,
      referenceDisplayKey: "creditor_name",
    },
    {
      key: "declared_amount",
      label: "申报金额",
      fieldType: "decimal",
      required: true,
      constraints: { min: 0 },
    },
    {
      key: "interest_amount",
      label: "利息",
      fieldType: "decimal",
      constraints: { min: 0 },
    },
    {
      key: "claim_nature",
      label: "债权性质",
      fieldType: "single_select",
      required: true,
      options: [...DISTRIBUTION_CLAIM_NATURES],
    },
    {
      key: "declared_date",
      label: "申报日期",
      fieldType: "date",
      required: true,
    },
    { key: "evidence_note", label: "证据材料说明", fieldType: "text" },
    {
      key: "review_status",
      label: "审查状态",
      fieldType: "single_select",
      required: true,
      options: ["待审查", "审查中", "已审定", "部分审定", "不予审定"],
    },
    {
      key: "reviewed_amount",
      label: "审定金额",
      fieldType: "decimal",
      constraints: { min: 0 },
    },
    { key: "review_opinion", label: "审查意见", fieldType: "text" },
  ];
}

function randomHexKey(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 确定性安全 record key（sync_ + 24位 hex），同一输入跨浏览器/Bun 恒定不变。 */
export function deterministicSyncRecordKey(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 5381;
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0;
    h3 = ((h3 << 5) + h3 + ch) >>> 0;
  }
  return `sync_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}${h3.toString(16).padStart(8, "0")}`;
}

export function normalizeIdentityCode(value: string): string {
  return value.trim().toUpperCase();
}

export function hasRequiredColumns(
  sheet: StoredSheetInfo,
  requiredKeys: readonly string[],
): boolean {
  const keys = new Set((sheet.column_defs ?? []).map((col) => col.key));
  return requiredKeys.every((key) => keys.has(key));
}

export function mapClaimItemNature(item: {
  nature?: string | null;
  title?: string | null;
  priority_claim?: string | null;
  note?: string | null;
}): DistributionClaimNature {
  const hint = `${item.title ?? ""} ${item.priority_claim ?? ""} ${item.note ?? ""}`;
  if (/劣后/u.test(hint)) return "劣后债权";
  return normalizeClaimNatureLabel(item.nature ?? "");
}

export function deriveReviewStatus(row: ReconRow): ClaimsReviewStatus {
  if (row.latest_decision) {
    const confirmedCents = toCents(
      row.latest_decision.confirmed_principal
        + row.latest_decision.confirmed_interest
        + row.latest_decision.confirmed_penalty,
    );
    const unconfirmedCents = toCents(row.latest_decision.unconfirmed_amount);
    return decisionReviewStatus(confirmedCents, unconfirmedCents);
  }
  if (
    row.portal_stage === "under_review"
    || row.portal_stage === "needs_info"
    || row.portal_stage === "decision_published"
    || row.portal_stage === "objected"
    || row.portal_stage === "litigation_pending"
    || row.portal_stage === "final"
  ) {
    return "审查中";
  }
  return "待审查";
}

function decisionReviewStatus(confirmedCents: number, unconfirmedCents: number): ClaimsReviewStatus {
  if (confirmedCents === 0) return "不予审定";
  return unconfirmedCents > 0 ? "部分审定" : "已审定";
}

function itemDecisionsByIndex(row: ReconRow): Map<number, ClaimItemDecision> {
  return new Map(row.latest_decision?.item_decisions?.map((item) => [item.item_index, item]));
}

function confirmedItemCents(item: ClaimItemDecision): number {
  return toCents(item.confirmed_principal + item.confirmed_interest + item.confirmed_penalty);
}

function adjudicatedNature(item: ReconRow["claim_items"][number], decision?: ClaimItemDecision): DistributionClaimNature {
  return decision ? normalizeClaimNatureLabel(decision.nature) : mapClaimItemNature(item);
}

export function buildEvidenceNote(
  row: ReconRow,
  item?: ReconRow["claim_items"][number],
): string | undefined {
  const parts: string[] = [];
  if (item) {
    const itemDesc = [
      item.title ? `[${item.title}]` : "",
      item.priority_claim ? `优先权主张：${item.priority_claim}` : "",
      item.note ?? "",
    ]
      .filter(Boolean)
      .join(" ");
    if (itemDesc) parts.push(itemDesc);
  }
  const files = row.attachments
    .map((a) => {
      const typeLabel = a.attachment_type ? CLAIM_ATTACHMENT_LABELS[a.attachment_type] : "材料";
      return a.file_name ? `${typeLabel}：${a.file_name}` : typeLabel;
    })
    .filter(Boolean);
  if (files.length > 0) {
    parts.push(`已上传附件(${files.length})：${files.join("；")}`);
  }
  return parts.length > 0 ? parts.join(" | ") : undefined;
}

/**
 * 已发布的结论先从劣后项扣减不予确认金额，再以剩余申报金额为权重分摊总确认额。
 * 全程按整数分分配，单项确认额以其申报金额为上限。
 */
export function allocateDecisionToItemsCents(
  row: ReconRow,
): { totalConfirmedCents: number; itemCents: number[] } | null {
  if (!row.latest_decision) return null;
  const totalConfirmedCents = toCents(
    row.latest_decision.confirmed_principal
      + row.latest_decision.confirmed_interest
      + row.latest_decision.confirmed_penalty,
  );
  if (row.claim_items.length === 0) {
    return { totalConfirmedCents, itemCents: [totalConfirmedCents] };
  }
  if (row.latest_decision.item_decisions?.length) {
    const byIndex = itemDecisionsByIndex(row);
    return {
      totalConfirmedCents,
      itemCents: row.claim_items.map((_, index) => {
        const item = byIndex.get(index);
        return item ? confirmedItemCents(item) : 0;
      }),
    };
  }
  const rawWeights = row.claim_items.map((item) =>
    toCents((item.principal ?? 0) + (item.fixed_interest ?? 0) + (item.penalty ?? 0)),
  );
  const weightSum = rawWeights.reduce((sum, w) => sum + w, 0);
  const unconfirmedCents = toCents(row.latest_decision.unconfirmed_amount);
  const deduction = Math.min(unconfirmedCents, weightSum - totalConfirmedCents);
  if (deduction > 0) {
    const subordinated = row.claim_items.map((item) => mapClaimItemNature(item) === "劣后债权");
    if (subordinated.some(Boolean) && subordinated.some((isSubordinated) => !isSubordinated)) {
      const deductions = allocateProRataCents(deduction, rawWeights.map((weight, index) => subordinated[index] ? weight : 0));
      const remainingWeights = rawWeights.map((weight, index) => weight - deductions[index]!);
      return { totalConfirmedCents, itemCents: allocateProRataCents(totalConfirmedCents, remainingWeights) };
    }
  }
  const weights = weightSum > 0 ? rawWeights : row.claim_items.map(() => 1);
  return {
    totalConfirmedCents,
    itemCents: allocateProRataCents(totalConfirmedCents, weights),
  };
}

export function buildCreditorVotingSummary(row: ReconRow): { votingWeight: number; reorgGroupSummary: string } | null {
  const allocation = allocateDecisionToItemsCents(row);
  if (!allocation) return null;
  const decisions = itemDecisionsByIndex(row);
  const groups = new Map<string, number>();
  const temporaryWeight = row.latest_decision?.temporary_voting_weight ?? 0;
  let votingCents = 0;
  if (!row.claim_items.length) {
    votingCents += allocation.totalConfirmedCents;
    if (allocation.totalConfirmedCents > 0) groups.set("普通债权", allocation.totalConfirmedCents);
  }
  for (const [index, item] of row.claim_items.entries()) {
    const cents = allocation.itemCents[index] ?? 0;
    if (!cents) continue;
    const decision = decisions.get(index);
    const nature = adjudicatedNature(item, decision);
    const waivedSecured = decision?.waived_priority === true && nature === "有财产担保债权";
    const ordinary = decision ? decision.nature === "ordinary" : nature === "普通债权" && item.nature !== "other";
    if (ordinary || waivedSecured) votingCents += cents;
    if (temporaryWeight > 0 && (ordinary || waivedSecured)) continue;
    const group = decision?.voting_group || (waivedSecured ? "普通债权" : nature);
    groups.set(group, (groups.get(group) ?? 0) + cents);
  }
  if (temporaryWeight > 0) {
    for (const group of groups.keys()) {
      const shares = parseReorgGroupSummary({ [group]: 1 });
      if (shares.ordinary || shares.small_ordinary) groups.delete(group);
    }
    votingCents = toCents(temporaryWeight);
    groups.set("普通债权", votingCents);
  }
  return {
    votingWeight: centsToYuan(votingCents),
    reorgGroupSummary: [...groups].map(([group, cents]) => `${group} ${centsToYuan(cents).toFixed(2)}`).join("；"),
  };
}

/** 从对账行汇集《破产财产分配测算》的待测算债权条目。 */
export function buildDistributionClaimsFromReconRows(
  rows: readonly ReconRow[],
  options: { includeUnpublished?: boolean } = {},
): DistributionClaimInput[] {
  const out: DistributionClaimInput[] = [];
  for (const row of rows) {
    const claim = {
      creditorName: row.name ?? "未命名债权人",
      identityCode: row.identity_code,
      rosterId: row.roster_id ?? undefined,
      submissionId: row.submission_id ?? undefined,
      portalStage: row.portal_stage,
    };
    const disputed = isDisputed(row.portal_stage);
    if (row.latest_decision) {
      const allocation = allocateDecisionToItemsCents(row);
      if (!allocation) continue;
      const unconfirmedCents = toCents(row.latest_decision.unconfirmed_amount);
      if (row.claim_items.length > 0 && (disputed || allocation.totalConfirmedCents > 0)) {
        const decisions = itemDecisionsByIndex(row);
        const reserve = disputed ? allocateProRataCents(unconfirmedCents, row.claim_items.map((item, index) => {
          const itemDecision = decisions.get(index);
          if (itemDecision) return toCents(itemDecision.unconfirmed_amount);
          const claimed = toCents((item.principal ?? 0) + (item.fixed_interest ?? 0) + (item.penalty ?? 0));
          return Math.max(0, claimed - (allocation.itemCents[index] ?? 0));
        })) : [];
        const firstConfirmedIndex = allocation.itemCents.findIndex((cents) => cents > 0);
        row.claim_items.forEach((item, index) => {
          const confirmedAmount = centsToYuan(allocation.itemCents[index] ?? 0);
          const unconfirmedAmount = centsToYuan(disputed ? reserve[index] ?? 0 : index === firstConfirmedIndex ? unconfirmedCents : 0);
          if (!confirmedAmount && !unconfirmedAmount) return;
          const decision = decisions.get(index);
          const nature = adjudicatedNature(item, decision);
          const waived = nature === "有财产担保债权" && decision?.waived_priority === true;
          out.push({
            ...claim,
            claimNature: waived ? "普通债权" : nature,
            collateralTag: decision?.collateral_tag || item.collateral_tag,
            confirmedAmount,
            unconfirmedAmount,
          });
        });
        const remaining = disputed ? unconfirmedCents - reserve.reduce((sum, cents) => sum + cents, 0) : 0;
        if (remaining > 0) out.push({ ...claim, confirmedAmount: 0, unconfirmedAmount: centsToYuan(remaining) });
      } else {
        out.push({
          ...claim,
          claimNature: "普通债权",
          confirmedAmount: centsToYuan(allocation.totalConfirmedCents),
          unconfirmedAmount: centsToYuan(unconfirmedCents),
        });
      }
      continue;
    }

    if ((!options.includeUnpublished && !disputed) || !row.submission_id || row.declared_status === "draft") continue;
    const amounts = (amount: number) => disputed ? { confirmedAmount: 0, unconfirmedAmount: amount } : { confirmedAmount: amount };
    if (row.claim_items.length > 0) {
      for (const item of row.claim_items) {
        const amount = centsToYuan(
          toCents((item.principal ?? 0) + (item.fixed_interest ?? 0) + (item.penalty ?? 0)),
        );
        if (amount <= 0) continue;
        out.push({
          ...claim,
          claimNature: mapClaimItemNature(item),
          collateralTag: item.collateral_tag,
          ...amounts(amount),
        });
      }
    } else {
      const fallbackInterest = row.declared_fixed_interest ?? row.calculation?.total_interest ?? 0;
      const fallbackPenalty = row.declared_penalty ?? row.calculation?.penalty_amount ?? 0;
      const amount = centsToYuan(toCents((row.declared_principal ?? 0) + fallbackInterest + fallbackPenalty));
      if (amount > 0) out.push({ ...claim, claimNature: "普通债权", ...amounts(amount) });
    }
  }
  return out;
}

function formatMultidimError(err: unknown, contextLabel: string): string {
  if (extractNativeQuotaError(err)) {
    const failure = mapQuotaFailure(err, { kind: "workspace_admin" });
    if (failure.kind === "exceeded") {
      return `${quotaExceededMessage(failure.violations)}（操作：${contextLabel}）`;
    }
  }
  const message = describeWriteError(err);
  if (/quota-sheets-exceeded/iu.test(message)) {
    return `当前套餐的数据表数量已达上限，无法新建${contextLabel}。请升级套餐或删除闲置数据表后重试。`;
  }
  if (/quota-fields-exceeded/iu.test(message)) {
    return `当前套餐的单表字段数已达上限，无法新建${contextLabel}。请升级套餐后重试。`;
  }
  if (/quota-records-exceeded/iu.test(message)) {
    return `当前套餐的单个数据表记录数已达上限，无法继续写入${contextLabel}。请减少行数或升级套餐后重试。`;
  }
  return message;
}

/** A derived table write retains its already-confirmed row count on failure.
 * The original source rows remain unchanged; the caller must check before
 * repeating a potentially committed operation. */
export class MultidimWriteOutcomeError extends Error {
  constructor(readonly issue: WriteIssue, cause: unknown) {
    super(writeIssueText(issue, currentLocale.current), { cause });
  }
}
function multidimWriteFailure(err: unknown, label: string, confirmed = 0): Error {
  const raw = issueFromWriteCause(err, "data", { kind: "workspace_admin" });
  // Preserve the existing, explicit legacy quota refusal even when the
  // database wraps it as a transaction error. It is not a lost receipt.
  const legacyQuota = /\bquota-(records|fields|sheets)-exceeded\b/iu.exec(describeWriteError(err))?.[1]?.toLowerCase();
  const quotaIssue: WriteIssue | undefined = legacyQuota
    ? { code: legacyQuota === "records" ? "record-limit" : legacyQuota === "fields" ? "field-limit" : "table-limit" }
    : extractNativeQuotaError(err) ? raw : undefined;
  const issue: WriteIssue = quotaIssue ?? (raw.code === "workbook-archived" ? raw
    : raw.code === "network" || raw.code === "unknown" || isWriteOutcomeUnconfirmed(err) ? { code: "unconfirmed" } : raw);
  if (confirmed || issue.code === "unconfirmed" || issue.code === "workbook-archived") {
    return new MultidimWriteOutcomeError({ ...issue, ...(confirmed ? { savedRows: confirmed } : {}) }, err);
  }
  return new Error(formatMultidimError(err, label), { cause: err });
}

async function confirmMultidimRow(conn: Pick<SurrealConn, "query">, id: string, data: Record<string, unknown>) {
  const rows = await conn.query<{id?: unknown}>("UPSERT $target MERGE $data; /* redact */", {
    target: toRecordId(id), data,
  });
  if (!Array.isArray(rows) || rows.length !== 1 || !recordIdentityEquals(rows[0]?.id, id)) {
    throw new Error(WORKBOOK_WRITE_UNCONFIRMED);
  }
}

async function detectLegacyRecordQuota(conn: Pick<SurrealConn, "query">): Promise<boolean> {
  try {
    const result = await conn.query<boolean>("RETURN record::exists(workspace_resource_quota:current);");
    const exists = Array.isArray(result) ? result[0] : result;
    return exists === true;
  } catch {
    return true;
  }
}

async function checkCapacityBeforeCreate(
  getWorkspaceQuotaView: (() => Promise<QuotaApiWorkspaceView | null>) | undefined,
  demands: readonly { label: string; businessFields: number; initialRecords: number }[],
): Promise<void> {
  if (!getWorkspaceQuotaView || demands.length === 0) return;
  let view: QuotaApiWorkspaceView | null = null;
  try {
    view = await getWorkspaceQuotaView();
  } catch {
    return;
  }
  if (!view || !("resources" in view)) return;
  const verdict = evaluateEntityCapacity(
    computeEntityCapacityNeed(demands),
    view.resources,
    "ent_probe",
  );
  if (verdict.kind === "insufficient") {
    notifyCapacityGaps(verdict.gaps);
    throw new Error(describeCapacityGaps(verdict.gaps));
  }
}

type SheetDdlSpec = {
  sheetId: string;
  tableName: string;
  label: string;
  templateSheetKey?: string;
  columns: GridColumnDef[];
};

function buildCreateSheetsTransaction(
  workbookId: string,
  createWorkbook: { name: string; templateRef?: string } | null,
  specs: readonly SheetDdlSpec[],
  legacyRecordQuota: boolean,
): { sql: string; bindings: Record<string, unknown> } {
  const statements: string[] = [];
  const bindings: Record<string, unknown> = {
    workbook: toRecordId(workbookId),
  };

  if (createWorkbook) {
    const firstSheetId = specs[0] ? `, last_opened_sheet: ${specs[0].sheetId}` : "";
    const templateClause = createWorkbook.templateRef ? ", template: $templateRef" : "";
    statements.push(
      `CREATE ${workbookId} CONTENT { name: $workbookName${firstSheetId}${templateClause} };`,
    );
    bindings.workbookName = createWorkbook.name;
    if (createWorkbook.templateRef) {
      bindings.templateRef = toRecordId(createWorkbook.templateRef);
    }
  }

  specs.forEach((spec, index) => {
    const fieldDdl = spec.columns
      .map((column) => {
        const schema = buildSurrealFieldSchema(column, spec.columns);
        return `DEFINE FIELD IF NOT EXISTS ${schema.fieldName} ON TABLE ${spec.tableName} ${schema.definition};`;
      })
      .join("\n");
    const quotaGuard = legacyRecordQuota
      ? buildRecordQuotaGuardSurql({ tableName: spec.tableName, sheetId: toRecordId(spec.sheetId) })
      : "";
    const tplKeyClause = spec.templateSheetKey ? `, template_sheet_key: $tplKey${index}` : "";
    statements.push(`DEFINE TABLE IF NOT EXISTS ${spec.tableName} SCHEMALESS CHANGEFEED 7d
  ${buildEntityTableMemberPermissions(spec.tableName)};
DEFINE FIELD IF NOT EXISTS created_at ON TABLE ${spec.tableName} TYPE datetime VALUE time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE ${spec.tableName} TYPE datetime VALUE time::now();
${fieldDdl}
${quotaGuard}
DEFINE EVENT OVERWRITE record_activity ON TABLE ${spec.tableName} WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE" THEN { LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" }; LET $rec = IF $event = "DELETE" { $before } ELSE { $after }; CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id }; };
CREATE ${spec.sheetId} CONTENT { workbook: $workbook, label: $label${index}, table_name: $tableName${index}, column_defs: $columnDefs${index}${tplKeyClause} };`);

    bindings[`label${index}`] = spec.label;
    bindings[`tableName${index}`] = spec.tableName;
    bindings[`columnDefs${index}`] = spec.columns.map(gridColumnToStoredDef);
    if (spec.templateSheetKey) {
      bindings[`tplKey${index}`] = spec.templateSheetKey;
    }
  });

  return {
    sql: `BEGIN TRANSACTION;\n${statements.join("\n")}\nCOMMIT TRANSACTION;`,
    bindings,
  };
}

async function loadWorkbooksAndSheets(conn: Pick<SurrealConn, "query">): Promise<{
  workbooks: StoredWorkbookInfo[];
  sheets: StoredSheetInfo[];
}> {
  const [workbooks, sheets] = await Promise.all([
    conn.query<StoredWorkbookInfo>("SELECT id, name, template FROM workbook ORDER BY updated_at DESC;"),
    conn.query<StoredSheetInfo>(
      "SELECT id, workbook, label, table_name, column_defs, template_sheet_key FROM sheet;",
    ),
  ]);
  return { workbooks, sheets };
}

async function findBankruptcyTemplateId(conn: Pick<SurrealConn, "query">): Promise<string | undefined> {
  try {
    const rows = await conn.query<{ id: unknown }>(
      'SELECT id FROM workbook_template WHERE key = "bankruptcy-claims" LIMIT 1;',
    );
    return rows[0]?.id ? String(rows[0].id) : undefined;
  } catch {
    return undefined;
  }
}

function pickClaimsWorkbookAndSheets(
  workbooks: readonly StoredWorkbookInfo[],
  sheets: readonly StoredSheetInfo[],
): {
  workbookId: string | null;
  creditorsSheet: StoredSheetInfo | null;
  claimsSheet: StoredSheetInfo | null;
} {
  const byWb = new Map<string, { creditors?: StoredSheetInfo; claims?: StoredSheetInfo }>();
  for (const sheet of sheets) {
    const wbId = sheet.workbook ? String(sheet.workbook) : "";
    if (!wbId) continue;
    const entry = byWb.get(wbId) ?? {};
    if (hasRequiredColumns(sheet, CREDITOR_REQUIRED_KEYS)) {
      if (!entry.creditors || sheet.template_sheet_key === "creditors" || sheet.label === "债权人") {
        entry.creditors = sheet;
      }
    }
    if (hasRequiredColumns(sheet, CLAIM_REQUIRED_KEYS)) {
      if (!entry.claims || sheet.template_sheet_key === "claims" || sheet.label === "债权申报") {
        entry.claims = sheet;
      }
    }
    byWb.set(wbId, entry);
  }

  for (const [wbId, entry] of byWb) {
    if (entry.creditors && entry.claims) {
      return { workbookId: wbId, creditorsSheet: entry.creditors, claimsSheet: entry.claims };
    }
  }
  for (const [wbId, entry] of byWb) {
    if (entry.creditors || entry.claims) {
      return {
        workbookId: wbId,
        creditorsSheet: entry.creditors ?? null,
        claimsSheet: entry.claims ?? null,
      };
    }
  }

  const preferredWb =
    workbooks.find((w) => w.name === "破产债权管理台账")
    ?? workbooks.find((w) => w.name === "债权对账")
    ?? null;
  return {
    workbookId: preferredWb ? String(preferredWb.id) : null,
    creditorsSheet: null,
    claimsSheet: null,
  };
}

/**
 * 一、债权审查结论一键同步多维表格台账：
 * - 定位或按需创建《债权人》(creditors) 与《债权申报》(claims) 多维表；
 * - 幂等 Upsert 债权人（含根据已发布 claim_decision 计算的 voting_weight）；
 * - 幂等 Upsert 债权申报（优先核减劣后项，再分摊审定额）。
 */
export async function syncClaimsToMultidimSheets(
  conn: Pick<SurrealConn, "query">,
  input: {
    rows: readonly ReconRow[];
    findings?: readonly ReconFinding[];
  },
  options: MultidimSyncOptions = {},
): Promise<ClaimsMultidimSyncResult> {
  const generateKey = options.generateKey ?? randomHexKey;
  const { workbooks, sheets } = await loadWorkbooksAndSheets(conn);
  const picked = pickClaimsWorkbookAndSheets(workbooks, sheets);

  let workbookId = picked.workbookId;
  let needCreateWorkbook = false;
  if (!workbookId) {
    workbookId = `workbook:${generateKey()}`;
    needCreateWorkbook = true;
  }

  const specsToCreate: SheetDdlSpec[] = [];
  let creditorsSheetId = picked.creditorsSheet ? String(picked.creditorsSheet.id) : "";
  let creditorsTableName = picked.creditorsSheet?.table_name ?? "";
  let creditorsSheetLabel = picked.creditorsSheet?.label || "债权人";

  if (!picked.creditorsSheet) {
    const key = generateKey();
    creditorsSheetId = `sheet:${key}`;
    creditorsTableName = `ent_cred_${key}`;
    creditorsSheetLabel = "债权人";
    specsToCreate.push({
      sheetId: creditorsSheetId,
      tableName: creditorsTableName,
      label: creditorsSheetLabel,
      templateSheetKey: "creditors",
      columns: CREDITORS_SHEET_COLUMNS,
    });
  }

  let claimsSheetId = picked.claimsSheet ? String(picked.claimsSheet.id) : "";
  let claimsTableName = picked.claimsSheet?.table_name ?? "";
  let claimsSheetLabel = picked.claimsSheet?.label || "债权申报";

  if (!picked.claimsSheet) {
    const key = generateKey();
    claimsSheetId = `sheet:${key}`;
    claimsTableName = `ent_clm_${key}`;
    claimsSheetLabel = "债权申报";
    specsToCreate.push({
      sheetId: claimsSheetId,
      tableName: claimsTableName,
      label: claimsSheetLabel,
      templateSheetKey: "claims",
      columns: buildClaimsSheetColumns(creditorsTableName, creditorsSheetId),
    });
  }

  if (specsToCreate.length > 0) {
    await checkCapacityBeforeCreate(
      options.getWorkspaceQuotaView,
      specsToCreate.map((spec) => ({
        label: spec.label,
        businessFields: spec.columns.length,
        initialRecords: 0,
      })),
    );
    const legacyRecordQuota = await detectLegacyRecordQuota(conn);
    const templateRef = needCreateWorkbook ? await findBankruptcyTemplateId(conn) : undefined;
    const txn = buildCreateSheetsTransaction(
      workbookId,
      needCreateWorkbook ? { name: "破产债权管理台账", templateRef } : null,
      specsToCreate,
      legacyRecordQuota,
    );
    try {
      await conn.query(txn.sql, txn.bindings);
    } catch (err) {
      throw multidimWriteFailure(err, "债权管理台账多维表");
    }
  }

  if (picked.creditorsSheet && !hasRequiredColumns(picked.creditorsSheet, [REORG_GROUP_SUMMARY_COLUMN.key])
    && input.rows.some((row) => row.latest_decision)) {
    const schema = buildSurrealFieldSchema(REORG_GROUP_SUMMARY_COLUMN);
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(creditorsTableName)) throw new Error("债权人表名无效");
    try {
      await conn.query(
        `BEGIN TRANSACTION;
         DEFINE FIELD IF NOT EXISTS ${schema.fieldName} ON TABLE ${creditorsTableName} ${schema.definition};
         UPDATE $sheet SET column_defs += [$column] WHERE $column.key NOTINSIDE column_defs.key;
         COMMIT TRANSACTION;`,
        { sheet: toRecordId(creditorsSheetId), column: gridColumnToStoredDef(REORG_GROUP_SUMMARY_COLUMN) },
      );
    } catch (err) {
      throw multidimWriteFailure(err, "债权人表的重整表决组摘要");
    }
  }

  // 读取既有债权人与申报行，用于按标准化 identity_number 查重匹配并保持幂等
  const existingCreditors = await conn.query<{
    id: unknown;
    identity_number?: unknown;
    identity_type?: unknown;
    voting_weight?: unknown;
  }>(`SELECT id, identity_number, identity_type, voting_weight FROM type::table($tb);`, {
    tb: creditorsTableName,
  });

  const existingByCode = new Map<string, (typeof existingCreditors)[number]>();
  for (const rec of existingCreditors) {
    const code = typeof rec.identity_number === "string" ? normalizeIdentityCode(rec.identity_number) : "";
    if (code && !existingByCode.has(code)) {
      existingByCode.set(code, rec);
    }
  }

  const findingByCode = new Map<string, ReconFinding>();
  for (const f of input.findings ?? []) {
    if (typeof f.identity_code === "string" && f.identity_code.trim()) {
      findingByCode.set(normalizeIdentityCode(f.identity_code), f);
    }
  }

  const creditorIdByCode = new Map<string, string>();
  let syncedCreditors = 0;
  let syncedClaims = 0;

  try {
    // 1. 幂等 Upsert 《债权人》
    for (const row of input.rows) {
      // 未在名册且无申报的纯账面异常行（identity_mismatch）暂不写入债权人表
      if (row.transfer_identity_pending || (!row.roster_id && !row.submission_id && !row.name)) continue;
      const normCode = normalizeIdentityCode(row.identity_code);
      if (!normCode) continue;

      const existing = existingByCode.get(normCode) ?? row.previous_identity_codes?.map(
        (code) => existingByCode.get(normalizeIdentityCode(code)),
      ).find((entry) => entry !== undefined);
      const targetId = existing?.id
        ? String(existing.id)
        : `${creditorsTableName}:${deterministicSyncRecordKey(`creditor::${normCode}`)}`;

      const expectedIdType = row.subject_type === "enterprise" ? "统一社会信用代码" : "身份证";
      const existingIdType = typeof existing?.identity_type === "string" ? existing.identity_type.trim() : "";
      const identityType =
        row.subject_type === "enterprise" || row.subject_type === "person" || row.subject_type === "individual"
          ? expectedIdType
          : existingIdType || expectedIdType;

      const voting = buildCreditorVotingSummary(row);

      const creditorData = omitNullishSurrealFields({
        creditor_name: row.name ?? row.identity_code,
        identity_type: identityType,
        identity_number: row.identity_code.trim(),
        ...(row.contact_name ? { contact_name: row.contact_name } : {}),
        ...(row.contact_channel ? { contact_phone: row.contact_channel } : {}),
        ...(voting && {
          [ROSTER_VOTING_WEIGHT_FIELD]: voting.votingWeight,
          [ROSTER_REORG_SUMMARY_FIELD]: voting.reorgGroupSummary,
        }),
      });

      await confirmMultidimRow(conn, targetId, creditorData);
      creditorIdByCode.set(normCode, targetId);
      syncedCreditors += 1;
    }

    // 2. 幂等 Upsert 《债权申报》
    for (const row of input.rows) {
      if (!row.submission_id) continue;
      const normCode = normalizeIdentityCode(row.identity_code);
      const creditorRecordId = creditorIdByCode.get(normCode);
      if (!creditorRecordId) continue;

      const finding = findingByCode.get(normCode);
      const decisionAllocation = allocateDecisionToItemsCents(row);
      const reviewStatus = deriveReviewStatus(row);
      const reviewOpinion =
        row.latest_decision?.reason
        || row.manager_note
        || (typeof finding?.manager_note === "string" && finding.manager_note.trim() ? finding.manager_note.trim() : undefined);
      const declaredDate = row.submitted_at && Number.isFinite(Date.parse(row.submitted_at))
        ? new DateTime(row.submitted_at)
        : new DateTime(new Date());

      if (row.claim_items.length > 0) {
        const decisions = itemDecisionsByIndex(row);
        // 若此前无分笔时曾写过 single 兜底行，顺带清理避免重复
        const fallbackId = `${claimsTableName}:${deterministicSyncRecordKey(`claim::${row.submission_id}::single`)}`;
        await conn.query("DELETE $target;", { target: toRecordId(fallbackId) });

        for (let idx = 0; idx < row.claim_items.length; idx += 1) {
          const item = row.claim_items[idx]!;
          const itemRecordId = `${claimsTableName}:${deterministicSyncRecordKey(`claim::${row.submission_id}::item::${idx}`)}`;
          const declaredAmount = centsToYuan(toCents((item.principal ?? 0) + (item.penalty ?? 0)));
          const interestAmount = item.fixed_interest != null
            ? centsToYuan(toCents(item.fixed_interest))
            : undefined;
          const reviewedCents = decisionAllocation?.itemCents[idx];
          const reviewedAmount = reviewedCents === undefined ? undefined : centsToYuan(reviewedCents);
          const itemDecision = decisions.get(idx);
          const itemStatus = itemDecision
            ? decisionReviewStatus(reviewedCents ?? 0, toCents(itemDecision.unconfirmed_amount)) : reviewStatus;
          const evidenceNote = buildEvidenceNote(row, item);

          const claimData = omitNullishSurrealFields({
            creditor: toRecordId(creditorRecordId),
            declared_amount: declaredAmount,
            ...(interestAmount !== undefined ? { interest_amount: interestAmount } : {}),
            claim_nature: adjudicatedNature(item, itemDecision),
            declared_date: declaredDate,
            ...(evidenceNote ? { evidence_note: evidenceNote } : {}),
            review_status: itemStatus,
            ...(reviewedAmount !== undefined ? { reviewed_amount: reviewedAmount } : {}),
            ...(reviewOpinion ? { review_opinion: reviewOpinion } : {}),
          });

          await confirmMultidimRow(conn, itemRecordId, claimData);
          syncedClaims += 1;
        }
      } else {
        const singleId = `${claimsTableName}:${deterministicSyncRecordKey(`claim::${row.submission_id}::single`)}`;
        const declaredAmount = centsToYuan(
          toCents((row.declared_principal ?? 0) + (row.declared_penalty ?? 0)),
        );
        const interestRaw = row.declared_fixed_interest ?? row.calculation?.total_interest ?? undefined;
        const interestAmount = interestRaw !== undefined ? centsToYuan(toCents(interestRaw)) : undefined;
        const reviewedAmount = decisionAllocation
          ? centsToYuan(decisionAllocation.totalConfirmedCents)
          : undefined;
        const evidenceNote = buildEvidenceNote(row);

        const claimData = omitNullishSurrealFields({
          creditor: toRecordId(creditorRecordId),
          declared_amount: declaredAmount,
          ...(interestAmount !== undefined ? { interest_amount: interestAmount } : {}),
          claim_nature: "普通债权",
          declared_date: declaredDate,
          ...(evidenceNote ? { evidence_note: evidenceNote } : {}),
          review_status: reviewStatus,
          ...(reviewedAmount !== undefined ? { reviewed_amount: reviewedAmount } : {}),
          ...(reviewOpinion ? { review_opinion: reviewOpinion } : {}),
        });

        await confirmMultidimRow(conn, singleId, claimData);
        syncedClaims += 1;
      }
    }
  } catch (err) {
    throw multidimWriteFailure(err, "债权台账记录", syncedCreditors + syncedClaims);
  }

  return {
    workbookId,
    creditorsSheetId,
    creditorsTableName,
    creditorsSheetLabel,
    claimsSheetId,
    claimsTableName,
    claimsSheetLabel,
    syncedCreditors,
    syncedClaims,
    createdSheetsCount: specsToCreate.length,
  };
}

function pickDistributionWorkbookAndSheet(
  workbooks: readonly StoredWorkbookInfo[],
  sheets: readonly StoredSheetInfo[],
): {
  workbookId: string | null;
  distributionSheet: StoredSheetInfo | null;
} {
  const claimsPicked = pickClaimsWorkbookAndSheets(workbooks, sheets);
  const matchingDistSheets = sheets.filter((sheet) => hasRequiredColumns(sheet, DISTRIBUTION_REQUIRED_KEYS));
  const preferredSheet =
    matchingDistSheets.find(
      (s) => claimsPicked.workbookId && String(s.workbook ?? "") === claimsPicked.workbookId && s.label === DISTRIBUTION_SHEET_LABEL,
    )
    ?? matchingDistSheets.find(
      (s) => claimsPicked.workbookId && String(s.workbook ?? "") === claimsPicked.workbookId,
    )
    ?? matchingDistSheets.find((s) => s.label === DISTRIBUTION_SHEET_LABEL)
    ?? matchingDistSheets[0]
    ?? null;

  if (preferredSheet) {
    return {
      workbookId: preferredSheet.workbook ? String(preferredSheet.workbook) : claimsPicked.workbookId,
      distributionSheet: preferredSheet,
    };
  }

  const targetWbId =
    claimsPicked.workbookId
    ?? (workbooks[0]?.id ? String(workbooks[0].id) : null);
  return {
    workbookId: targetWbId,
    distributionSheet: null,
  };
}

/**
 * 二、《破产财产分配测算》多维表写入器：
 * - 在案件所在工作簿按需查找同名/同列结构多维表或新建 `ent_dist_...`（8 业务列 / 10 物理字段）；
 * - 事务化清空旧测算快照并写入本次全部测算行（含 `identity_hint` 脱敏尾号）；
 * - 命中套餐表/字段/记录配额时抛出友好中文提示。
 */
export async function writeDistributionSheet(
  conn: Pick<SurrealConn, "query">,
  result: ClaimsDistributionResult,
  options: MultidimSyncOptions = {},
): Promise<DistributionSheetWriteResult> {
  const generateKey = options.generateKey ?? randomHexKey;
  const { workbooks, sheets } = await loadWorkbooksAndSheets(conn);
  const picked = pickDistributionWorkbookAndSheet(workbooks, sheets);

  let workbookId = picked.workbookId;
  let needCreateWorkbook = false;
  if (!workbookId) {
    workbookId = `workbook:${generateKey()}`;
    needCreateWorkbook = true;
  }

  let sheetId = picked.distributionSheet ? String(picked.distributionSheet.id) : "";
  let tableName = picked.distributionSheet?.table_name ?? "";
  let sheetLabel = picked.distributionSheet?.label || DISTRIBUTION_SHEET_LABEL;
  let createdSheet = false;

  if (!picked.distributionSheet) {
    const key = generateKey();
    sheetId = `sheet:${key}`;
    tableName = `ent_dist_${key}`;
    sheetLabel = DISTRIBUTION_SHEET_LABEL;
    createdSheet = true;

    await checkCapacityBeforeCreate(options.getWorkspaceQuotaView, [
      {
        label: sheetLabel,
        businessFields: DISTRIBUTION_SHEET_COLUMNS.length,
        initialRecords: result.rows.length,
      },
    ]);
    const legacyRecordQuota = await detectLegacyRecordQuota(conn);
    const templateRef = needCreateWorkbook ? await findBankruptcyTemplateId(conn) : undefined;
    const ddlTxn = buildCreateSheetsTransaction(
      workbookId,
      needCreateWorkbook ? { name: "破产债权管理台账", templateRef } : null,
      [
        {
          sheetId,
          tableName,
          label: sheetLabel,
          columns: DISTRIBUTION_SHEET_COLUMNS,
        },
      ],
      legacyRecordQuota,
    );
    try {
      await conn.query(ddlTxn.sql, ddlTxn.bindings);
    } catch (err) {
      throw multidimWriteFailure(err, DISTRIBUTION_SHEET_LABEL);
    }
  } else if (options.getWorkspaceQuotaView) {
    try {
      const view = await options.getWorkspaceQuotaView();
      if (view && "resources" in view) {
        const verdict = evaluateEntityCapacity(
          {
            tables: 0,
            maxPhysicalFields: 0,
            maxRecordsPerTable: result.rows.length,
          },
          view.resources,
          tableName,
        );
        if (verdict.kind === "insufficient") {
          notifyCapacityGaps(verdict.gaps);
          throw new Error(describeCapacityGaps(verdict.gaps));
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("当前套餐容量不足")) throw err;
    }
  }

  try {
    await conn.query(
      `BEGIN TRANSACTION;
DELETE type::table($table);
FOR $row IN $rows {
  CREATE type::table($table) CONTENT $row;
};
COMMIT TRANSACTION;`,
      {
        table: tableName,
        rows: result.rows.map((row) => ({
          creditor_name: row.creditor_name,
          identity_hint: row.identity_hint,
          priority_tier: row.priority_tier,
          confirmed_amount: row.confirmed_amount,
          payout_rate_pct: row.original_secured_payout_rate_pct ?? row.payout_rate_pct,
          allocated_amount: row.allocated_amount,
          unpaid_amount: row.unpaid_amount,
          note: row.note,
        })),
      },
    );
  } catch (err) {
    throw multidimWriteFailure(err, DISTRIBUTION_SHEET_LABEL);
  }

  return {
    workbookId,
    sheetId,
    tableName,
    sheetLabel,
    writtenRows: result.rows.length,
    createdSheet,
  };
}
