import { bankruptcyCalendarDate } from "@surreal-ck/shared/bankruptcy-deadlines";
import { paperProgress } from "./paper-additions";
import { isWorkbookWriteArchived, isWriteOutcomeUnconfirmed, WORKBOOK_WRITE_ARCHIVED, WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { paperIntake } from "./paper";
import { DateTime, isRetryableConflict, RecordId, StringRecordId } from "surrealdb";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import {
  canAmendClaim,
  caseCurrency,
  claimIdentityHint,
  claimObjectionReceiptNo,
  claimProgressStage,
  claimReceiptNo,
  CLAIM_NATURE_LABELS,
  CLAIM_PROGRESS_LABELS,
  isClaimAttachmentType,
  isClaimNature,
  publicClaimStage,
  type ClaimItemDecision,
  type ClaimItem,
  type ClaimPortalAttachment,
  type ClaimPortalObjection,
  type ClaimPortalSubmission,
  type ClaimPortalSupplement,
  type ClaimPortalTokenStatus,
  type ClaimPortalTransferProvenance,
  type ClaimProgressEvent,
  type ClaimProgressStage,
  type CreditorPayoutAccount,
  type PublicClaimsSchedule,
  type PublicClaimsScheduleEntry,
  type PublicEmployeeClaim,
  type PublishedClaimDecision,
  type SupplementFeeStatus,
} from "@surreal-ck/shared/claims-portal";
import { roundCents } from "@surreal-ck/shared/claims-interest";
import { redactClaimPortalLinks } from "@surreal-ck/shared/creditor-announcements";
import { getRootDatabaseSession, withPinnedRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { toIsoDateTimeString, toStringRecordId, toSurrealNone } from "../db/surreal-values";
import { reconcileUploads, uploadRegistered } from "./attachment-intent";
import { HttpError } from "../http-error";
import { resolveWorkspaceBySlug } from "../../ai/office/employee-service";
import { getClaimsAttachmentConfig, getClaimsPortalPepper } from "./config";
import {
  FAIL_THRESHOLD,
  FAIL_WINDOW_MS,
  LOCK_MS,
  MAX_ATTACHMENT_BYTES,
  FILING_PAUSED,
  OPEN_FAILURE_MESSAGE,
  SESSION_TTL_MS,
} from "./constants";
import { decodePortalSession, encodePortalSession, generateToken, hashToken } from "./crypto";
import {
  createAttachmentStorage,
  getTmpDirAvailableBytes,
  requiredUploadHeadroomBytes,
  type ClaimsAttachmentStorage,
} from "./storage";
import {
  assertAttachmentMeta,
  assertPlainTextAttachment,
  assertSubmissionComplete,
  normalizeDraft,
  type NormalizedDraft,
  type SubmissionDraftInput,
} from "./validation";

export type ClaimsQueryable = {
  query: (sql: string, vars?: Record<string, unknown>) => Promise<unknown>;
};

type PortalWorkspace = { dbName: string; name?: string };

export type ClaimsPortalDeps = {
  isWorkspaceReadOnly?: (database: string) => Promise<boolean>;
  getSession?: (workspaceDb: string) => Promise<ClaimsQueryable>;
  withPinnedSession?: <T>(workspaceDb: string, run: (db: ClaimsQueryable) => Promise<T>) => Promise<T>;
  resolveWorkspace?: (slug: string) => Promise<PortalWorkspace | null>;
  getPepper?: () => string | null;
  getAttachmentConfig?: () => ReturnType<typeof getClaimsAttachmentConfig>;
  /** 注入存储实现；缺省按附件配置创建（CF API 或 S3）。 */
  createStorage?: (config: NonNullable<ReturnType<typeof getClaimsAttachmentConfig>>) => ClaimsAttachmentStorage;
  /** 注入磁盘可用空间检查（默认 statfs os.tmpdir()）；返回可用字节数。 */
  checkDiskSpace?: () => Promise<number>;
  now?: () => number;
};

type TokenRow = {
  id?: unknown;
  roster_id?: unknown;
  token_hash?: unknown;
  status?: unknown;
  opened_at?: unknown;
  last_attempt_at?: unknown;
  failure_count?: unknown;
  locked_until?: unknown;
  created_by?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
};

const tokenStatusMessages = {
  invalid: "该专属申报链接无效，请核对管理人发送的完整链接",
  transferred: "该专属申报链接已因债权转让作废，请使用管理人向受让人签发的新专属链接办理",
  revoked: "该专属申报链接已作废或已被新链接替换，请使用最新签发的专属链接",
} as const;

type CaseRow = { paper_zone?: string; case_name?: string; acceptance_date?: string; filing_deadline?: string; supplement_fee_standard?: unknown; currency_code?: string };
type FilingAnnouncement = Pick<CaseRow, "case_name" | "filing_deadline">;

type RosterRow = {
  id?: unknown;
  name?: unknown;
  identity_code?: unknown;
  transfer_identity_pending?: boolean;
  employee_claim_id?: RecordId;
};

type SubmissionRow = {
  paper_actor?: string;
  paper_sequence?: number;
  paper_received?: string;
  paper_zone?: string;
  paper_review?: boolean;
  id?: unknown;
  roster_id?: unknown;
  identity_code?: unknown;
  claim_items?: ClaimItem[];
  principal?: unknown;
  fixed_interest?: unknown;
  rate_segments?: unknown;
  interest_start?: unknown;
  interest_end?: unknown;
  interest_method?: unknown;
  penalty?: unknown;
  statement?: unknown;
  status?: unknown;
  submitted_at?: unknown;
  portal_stage?: unknown;
  is_late_supplement?: boolean;
  supplement_fee_status?: SupplementFeeStatus;
  supplement_fee_note?: string;
  manager_note?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
};

type AttachmentRow = {
  id?: unknown;
  submission_id?: unknown;
  attachment_type?: unknown;
  file_name?: unknown;
  content_type?: unknown;
  byte_size?: unknown;
  storage_key?: unknown;
  uploaded_at?: unknown;
  created_at?: unknown;
};

type SupplementRow = {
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

type ObjectionRow = {
  id: RecordId;
  target_submission_id: RecordId;
  objector_roster_id: RecordId;
  kind: ClaimPortalObjection["kind"];
  grounds: string;
  requested_amount?: number;
  status: ClaimPortalObjection["status"];
  manager_reply?: string;
  lawsuit_case_no?: string;
  created_at: DateTime;
  replied_at?: DateTime;
};

type PayoutRow = {
  account_name: string;
  bank_name: string;
  account_number: string;
  bank_code?: string;
  updated_at: DateTime;
};

type TransferRow = {
  original_creditor_name: string;
  transferee_name: string;
  transfer_amount: number;
  notice_date: string;
  note?: string;
};

type DecisionAmounts = {
  confirmed_principal: number;
  confirmed_interest: number;
  confirmed_penalty: number;
  unconfirmed_amount: number;
};

type ClaimsScheduleRow = {
  id: RecordId;
  roster_id: RecordId;
  creditor_name?: string;
  identity_code: string;
  declared_natures?: unknown[];
  collateral_items?: Pick<ClaimItem, "nature" | "collateral_tag" | "priority_claim">[];
  status: string;
  portal_stage?: string;
  principal?: number;
  fixed_interest?: number;
  penalty?: number;
  is_late_supplement?: boolean;
  supplement_fee_status?: SupplementFeeStatus;
  decision?: DecisionAmounts & { natures?: unknown[] };
};

type EmployeePublicityRow = {
  id: RecordId;
  employee_name: string;
  identity_code?: string;
  wage_amount: number;
  compensation_amount: number;
  total_amount: number;
  publicity_status: PublicEmployeeClaim["publicityStatus"];
};

type PortalAccount = { workspaceDb: string; rosterId: string; tokenId?: string };

function collateralSummary(items: ClaimsScheduleRow["collateral_items"]): string | null {
  const summaries = (items ?? []).flatMap(({ nature, collateral_tag, priority_claim }) => {
    if (nature !== "secured" && nature !== "construction_priority") return [];
    const label = typeof collateral_tag === "string" ? collateral_tag.trim()
      .normalize("NFKC").replace(/[\r\n]+.*$/su, "")
      .replace(/(?:账号|账户|卡号|证件号|身份证号|附件|备注).*/u, "")
      .replace(/(?:\d[\s-]*){5,}[\dXx]?/gu, "****").trim().slice(0, 80) : "";
    const priority = typeof priority_claim === "string" ? priority_claim.match(/抵押|质押|留置/u)?.[0] : undefined;
    return [[label, priority ?? CLAIM_NATURE_LABELS[nature]].filter(Boolean).join(" · ")];
  });
  return [...new Set(summaries)].slice(0, 10).join("；") || null;
}

function toPublicObjection(row: ObjectionRow, rosterId: string): ClaimPortalObjection {
  const submittedByMe = String(row.objector_roster_id) === rosterId;
  return {
    id: String(row.id),
    receiptNo: claimObjectionReceiptNo(String(row.id)),
    targetSubmissionId: String(row.target_submission_id),
    kind: row.kind,
    submittedByMe,
    grounds: submittedByMe ? row.grounds : null,
    requestedAmount: row.requested_amount ?? null,
    status: row.status,
    managerReply: row.manager_reply ?? null,
    lawsuitCaseNo: row.lawsuit_case_no ?? null,
    createdAt: row.created_at.toISOString(),
    repliedAt: row.replied_at?.toISOString() ?? null,
  };
}

function toPublicPayoutAccount(row: PayoutRow): CreditorPayoutAccount {
  return {
    accountName: row.account_name,
    bankName: row.bank_name,
    accountNumberHint: `尾号 ${row.account_number.slice(-4)}`,
    bankCode: row.bank_code ?? null,
    confirmedAt: row.updated_at.toISOString(),
  };
}

function idOf(value: unknown): string | null {
  return toStringRecordId(value)?.toString() ?? (typeof value === "string" ? value : null);
}

function firstRow<T>(result: unknown): T | null {
  if (!Array.isArray(result)) return null;
  const batch = result[0];
  if (Array.isArray(batch)) return (batch[0] as T | undefined) ?? null;
  if (batch && typeof batch === "object") return batch as T;
  return null;
}

function rowsOf<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  const batch = result[0];
  return Array.isArray(batch) ? (batch as T[]) : batch ? [batch as T] : [];
}

async function readCase(db: ClaimsQueryable): Promise<CaseRow | null> {
  // 主档字段随迁移增量扩展，未登记的字段按缺省值处理。
  return firstRow<CaseRow>(await db.query("SELECT * FROM ONLY bankruptcy_case:current;"));
}

async function readFilingAnnouncement(db: ClaimsQueryable): Promise<FilingAnnouncement | null> {
  return firstRow<FilingAnnouncement>(await db.query(`
    SELECT case_name, filing_deadline, pinned, published_at FROM ONLY creditor_announcement
    WHERE status = "published" ORDER BY pinned DESC, published_at DESC LIMIT 1;
  `));
}

function isPastFilingDeadline(deadline: string | null, now: number, zone?: string): boolean {
  return deadline !== null && (bankruptcyCalendarDate(new Date(now), zone) ?? "") > deadline;
}

async function inactiveTokenStatus(db: ClaimsQueryable, token: TokenRow): Promise<"transferred" | "revoked"> {
  const rosterId = idOf(token.roster_id);
  const transfers = rosterId ? rowsOf<unknown>(await db.query(
    "SELECT VALUE id FROM claim_transfer_record WHERE roster_id = $roster LIMIT 1;",
    { roster: new StringRecordId(rosterId) },
  )) : [];
  return transfers.length ? "transferred" : "revoked";
}

function requirePepper(getPepper: () => string | null): string {
  const pepper = getPepper();
  if (!pepper) {
    throw new HttpError(501, "claims-portal-not-configured", "债权申报门户暂未启用，请联系案件管理人");
  }
  return pepper;
}

function invalidPortalSession(): HttpError {
  return new HttpError(401, "claims-session-invalid", "会话已失效，请重新打开链接");
}

function hasPortalRecordId(value: unknown, table: string): value is string {
  if (typeof value !== "string" || !value.startsWith(`${table}:`)) return false;
  const id = value.slice(table.length + 1);
  return /^(?:[a-zA-Z0-9_-]{1,128}|⟨[a-zA-Z0-9_-]{1,128}⟩)$/u.test(id);
}

function supplementRecord(value: unknown, table: "claim_supplement" | "claim_attachment"): StringRecordId {
  if (!hasPortalRecordId(value, table)) {
    throw new HttpError(400, "claims-supplement-reference-invalid", "补正请求或附件无效");
  }
  return new StringRecordId(value);
}

function requireAttachmentConfig(getConfig: () => ReturnType<typeof getClaimsAttachmentConfig>) {
  const config = getConfig();
  if (!config) {
    throw new HttpError(
      501,
      "attachment-storage-not-configured",
      "附件上传暂不可用，请稍后重试或联系案件管理人",
    );
  }
  return config;
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

function asDateMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // Surreal DateTime 等需经 jsonify；仅认 Date/string 会让限速窗口永远失效。
  const iso = toIsoDateTimeString(value);
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function portalPath(slug: string, token: string): string {
  return `/claims/${encodeURIComponent(slug)}/${encodeURIComponent(token)}`;
}

export const MAX_CLAIMS_TOKEN_BATCH = 500;

function issueError(cause: unknown): never {
  const quota = extractNativeQuotaError(cause);
  if (quota?.code === "quota_exceeded") {
    throw new HttpError(409, "claims-token-quota", "案件记录配额不足，未更改任何链接");
  }
  const error = cause instanceof Error ? cause.message : "";
  if (error.includes("claims-roster-ineligible")) {
    throw new HttpError(409, "claims-roster-ineligible", "名册中有职工专用记录或待绑定受让人，请核对后签发");
  }
  if (error.includes("claims-roster-not-found")) {
    throw new HttpError(404, "claims-roster-not-found", "名册中找不到所选债权人");
  }
  if (isRetryableConflict(cause) || error.includes("claim_access_token_one_active") || /transaction conflict/i.test(error)) {
    throw new HttpError(409, "claims-token-conflict", "链接已被其他操作更改，请刷新后重试");
  }
  if (quota) {
    console.error("[claims-portal] token issuance rejected by native quota", { code: quota.code });
    throw new HttpError(503, "claims-token-quota-unavailable", "配额服务暂不可用，未创建任何链接，请稍后重试");
  }
  console.error("[claims-portal] token issuance transaction failed", cause);
  throw new HttpError(500, "claims-token-issue-failed", "生成链接失败，签发结果未确认，请刷新链接列表核对后再重试");
}

/**
 * 批量签发前的配额预检只用于提前给出友好提示；真正的配额裁决由 fork 引擎在签发事务内原子执行。
 * 因此 INFO 不可读、契约不兼容或 ledger 不可信时跳过预检，不能把控制面读取失败变成签发失败。
 */
async function precheckTokenQuota(db: ClaimsQueryable, workspaceDb: string, requested: number): Promise<void> {
  let remaining: number | bigint | null | undefined;
  try {
    const quota = await new SurrealNativeQuotaClient(db).info(workspaceDb);
    if (!quota.ledger.usage_trusted) return;
    remaining = quota.usage?.tables.find((row) => row.table === "claim_access_token")?.record.remaining;
  } catch (cause) {
    console.warn("[claims-portal] token quota precheck skipped", cause instanceof Error ? cause.message : cause);
    return;
  }
  if (remaining != null && BigInt(remaining) < BigInt(requested)) {
    throw new HttpError(409, "claims-token-quota", "案件记录配额不足，未更改任何链接");
  }
}

export class ClaimsPortalService {
  private readonly isWorkspaceReadOnly: (database: string) => Promise<boolean>;
  private readonly getSession: (workspaceDb: string) => Promise<ClaimsQueryable>;
  private readonly withPinnedSession: <T>(workspaceDb: string, run: (db: ClaimsQueryable) => Promise<T>) => Promise<T>;
  private readonly resolveWorkspace: (slug: string) => Promise<PortalWorkspace | null>;
  private readonly getPepper: () => string | null;
  private readonly getAttachmentConfig: () => ReturnType<typeof getClaimsAttachmentConfig>;
  private readonly createStorage: (
    config: NonNullable<ReturnType<typeof getClaimsAttachmentConfig>>,
  ) => ClaimsAttachmentStorage;
  private readonly checkDiskSpace: () => Promise<number>;
  private readonly now: () => number;

  constructor(deps: ClaimsPortalDeps = {}) {
    this.isWorkspaceReadOnly = deps.isWorkspaceReadOnly ?? (async () => false);
    this.getSession = deps.getSession ?? ((db) => getRootDatabaseSession(db) as Promise<ClaimsQueryable>);
    this.withPinnedSession = deps.withPinnedSession ?? (
      deps.getSession
        ? async (db, run) => run(await this.getSession(db))
        : (db, run) => withPinnedRootDatabaseSession(db, env.SURREAL_NS, session => run(session as ClaimsQueryable))
    );
    this.resolveWorkspace = deps.resolveWorkspace ?? resolveWorkspaceBySlug;
    this.getPepper = deps.getPepper ?? (() => getClaimsPortalPepper());
    this.getAttachmentConfig = deps.getAttachmentConfig ?? (() => getClaimsAttachmentConfig());
    this.createStorage = deps.createStorage ?? createAttachmentStorage;
    this.checkDiskSpace = deps.checkDiskSpace ?? getTmpDirAvailableBytes;
    this.now = deps.now ?? (() => Date.now());
  }

  async resolvePortalWorkspace(slug: string): Promise<PortalWorkspace> {
    const workspace = await this.resolveWorkspace(slug);
    if (!workspace?.dbName) {
      throw new HttpError(404, "workspace-not-found", "案件不存在或暂未开放申报");
    }
    return workspace;
  }

  async resolveWorkspaceDb(slug: string): Promise<string> {
    return (await this.resolvePortalWorkspace(slug)).dbName;
  }

  async mintToken(input: {
    workspaceDb: string;
    slug: string;
    rosterId: string;
    createdBy: string;
  }): Promise<{ tokenPlaintext: string; tokenId: string; portalPath: string; status: string }> {
    const [issued] = await this.issueTokens({ ...input, rosterIds: [input.rosterId] }, false);
    return { tokenPlaintext: issued!.tokenPlaintext, tokenId: issued!.tokenId, portalPath: issued!.portalPath, status: "active" };
  }

  async mintTokenBatch(input: { workspaceDb: string; slug: string; rosterIds: unknown; createdBy: string }) {
    return this.issueTokens(input, true);
  }

  private async issueTokens(
    input: { workspaceDb: string; slug: string; rosterIds: unknown; createdBy: string },
    precheck: boolean,
  ) {
    const pepper = requirePepper(this.getPepper);
    if (!Array.isArray(input.rosterIds) || input.rosterIds.length === 0 || input.rosterIds.length > MAX_CLAIMS_TOKEN_BATCH) {
      throw new HttpError(400, "claims-token-batch-invalid", `请选择 1–${MAX_CLAIMS_TOKEN_BATCH} 位债权人`);
    }
    const rosterIds = input.rosterIds.map((value: unknown) => {
      if (typeof value !== "string" || !/^creditor_roster:.{1,256}$/u.test(value)) {
        throw new HttpError(400, "claims-roster-id-invalid", "债权人名册记录无效");
      }
      return new StringRecordId(value);
    });
    if (new Set(rosterIds.map(String)).size !== rosterIds.length) {
      throw new HttpError(400, "claims-token-batch-invalid", "请勿重复选择债权人");
    }
    const db = await this.getSession(input.workspaceDb);
    const roster = rowsOf<RosterRow>(await db.query(
      "SELECT id, name, identity_code, employee_claim_id, transfer_identity_pending FROM creditor_roster WHERE id INSIDE $rosterIds;",
      { rosterIds },
    ));
    if (roster.length !== rosterIds.length) {
      throw new HttpError(404, "claims-roster-not-found", "名册中找不到所选债权人");
    }
    if (roster.some((row) => row.employee_claim_id || row.transfer_identity_pending)) {
      throw new HttpError(409, "claims-roster-ineligible", "名册中有职工专用记录或待绑定受让人，请核对后签发");
    }
    if (precheck) await precheckTokenQuota(db, input.workspaceDb, roster.length);
    const issued = roster.map((row) => {
      const tokenPlaintext = generateToken();
      return {
        roster: new StringRecordId(idOf(row.id)!),
        tokenId: new RecordId("claim_access_token", crypto.randomUUID().replaceAll("-", "")),
        tokenPlaintext,
        name: String(row.name ?? ""),
        identityCode: String(row.identity_code ?? ""),
      };
    });
    try {
      await db.query(
        `BEGIN TRANSACTION;
        FOR $entry IN $entries {
          IF !(SELECT VALUE id FROM $entry.roster LIMIT 1)[0] {
            THROW "claims-roster-not-found";
          };
          LET $current = UPDATE $entry.roster SET updated_at = time::now()
            WHERE identity_code = $entry.identityCode AND name = $entry.name
              AND employee_claim_id = NONE AND transfer_identity_pending != true RETURN id;
          IF array::len($current) != 1 { THROW "claims-roster-ineligible"; };
          LET $revoked = UPDATE claim_access_token SET status = "revoked"
            WHERE roster_id = $entry.roster AND status = "active" RETURN id;
          FOR $old IN $revoked {
            CREATE claim_portal_audit SET action = "token_revoked", target = $old.id, actor = $createdBy;
          };
          CREATE $entry.token SET roster_id = $entry.roster, token_hash = $entry.hash,
            status = "active", created_by = $createdBy;
          CREATE claim_portal_audit SET action = "token_issued", target = $entry.token, actor = $createdBy;
        };
        COMMIT TRANSACTION;`,
        {
          entries: issued.map((item) => ({
            roster: item.roster, token: item.tokenId, hash: hashToken(item.tokenPlaintext, pepper),
            name: item.name, identityCode: item.identityCode,
          })),
          createdBy: input.createdBy,
        },
      );
    } catch (cause) {
      issueError(cause);
    }
    return issued.map(({ tokenId, tokenPlaintext, name, identityCode }) => ({
      tokenPlaintext, name, identityCode, tokenId: String(tokenId), portalPath: portalPath(input.slug, tokenPlaintext),
    }));
  }

  async revokeToken(input: { workspaceDb: string; tokenId: string; actor: string }): Promise<void> {
    if (!hasPortalRecordId(input.tokenId, "claim_access_token")) {
      throw new HttpError(400, "claims-token-id-invalid", "链接记录无效");
    }
    const db = await this.getSession(input.workspaceDb);
    try {
      await db.query(
        `BEGIN TRANSACTION;
        LET $revoked = UPDATE $tokenId SET status = "revoked" WHERE status = "active" RETURN id;
        FOR $row IN $revoked {
          CREATE claim_portal_audit SET action = "token_revoked", target = $row.id, actor = $actor;
        };
        COMMIT TRANSACTION;`,
        { tokenId: new StringRecordId(input.tokenId), actor: input.actor },
      );
    } catch (cause) {
      issueError(cause);
    }
  }

  async listTokens(input: { workspaceDb: string }): Promise<Array<{
    id: string;
    rosterId: string;
    status: string;
    openedAt: string | null;
    failureCount: number;
    lockedUntil: string | null;
    createdBy: string | null;
    createdAt: string | null;
  }>> {
    requirePepper(this.getPepper);
    const db = await this.getSession(input.workspaceDb);
    const rows = rowsOf<TokenRow>(
      await db.query(
        `SELECT id, roster_id, status, opened_at, failure_count, locked_until, created_by, created_at
         FROM claim_access_token ORDER BY created_at DESC;`,
      ),
    );
    return rows.flatMap((row) => {
      const id = idOf(row.id);
      const rosterId = idOf(row.roster_id);
      if (!id || !rosterId) return [];
      return [{
        id,
        rosterId,
        status: typeof row.status === "string" ? row.status : "unknown",
        openedAt: asDateMs(row.opened_at) !== null ? toIso(asDateMs(row.opened_at)!) : null,
        failureCount: typeof row.failure_count === "number" ? row.failure_count : 0,
        lockedUntil: asDateMs(row.locked_until) !== null ? toIso(asDateMs(row.locked_until)!) : null,
        createdBy: typeof row.created_by === "string" ? row.created_by : null,
        createdAt: asDateMs(row.created_at) !== null ? toIso(asDateMs(row.created_at)!) : null,
      }];
    });
  }

  async getTokenBootstrapStatus(input: { slug: string; tokenPlaintext: string }): Promise<ClaimPortalTokenStatus> {
    const pepper = requirePepper(this.getPepper);
    const workspace = await this.resolveWorkspace(input.slug);
    if (!workspace?.dbName) return { ok: true, tokenStatus: "invalid", message: tokenStatusMessages.invalid };
    const db = await this.getSession(workspace.dbName);
    const tokenHash = hashToken(input.tokenPlaintext, pepper);
    const token = firstRow<TokenRow>(await db.query(
      `SELECT id, roster_id, status, locked_until, created_at
       FROM claim_access_token WHERE token_hash = $tokenHash LIMIT 1; /* redact */`,
      { tokenHash },
    ));
    if (!token?.id) return { ok: true, tokenStatus: "invalid", message: tokenStatusMessages.invalid };
    if (token.status !== "active") {
      const tokenStatus = await inactiveTokenStatus(db, token);
      return { ok: true, tokenStatus, message: tokenStatusMessages[tokenStatus] };
    }
    if (await this.isWorkspaceReadOnly(workspace.dbName)) {
      return { ok: true, tokenStatus: "paused", message: FILING_PAUSED };
    }
    const [caseRow, announcement] = await Promise.all([readCase(db), readFilingAnnouncement(db)]);
    const caseName = caseRow?.case_name || announcement?.case_name;
    const effectiveFilingDeadline = caseRow?.filing_deadline ?? announcement?.filing_deadline ?? null;
    return {
      ok: true, tokenStatus: "active",
      caseName: caseName ? redactClaimPortalLinks(caseName) : null,
      ...(caseRow?.currency_code && { currencyCode: caseCurrency(caseRow.currency_code) }),
      acceptanceDate: caseRow?.acceptance_date ?? null,
      ...(caseRow?.paper_zone ? { filingTimeZone: caseRow.paper_zone } : {}),
      effectiveFilingDeadline,
      isPastFilingDeadline: isPastFilingDeadline(effectiveFilingDeadline, this.now(), caseRow?.paper_zone),
      supplementFeeStandard: typeof caseRow?.supplement_fee_standard === "string"
        ? redactClaimPortalLinks(caseRow.supplement_fee_standard) : null,
    };
  }

  async openSession(input: {
    workspaceDb: string;
    slug: string;
    tokenPlaintext: string;
    name: string;
    identityCode: string;
  }): Promise<{ sessionToken: string; rosterId: string; tokenId: string; exp: number }> {
    const pepper = requirePepper(this.getPepper);
    const now = this.now();
    const db = await this.getSession(input.workspaceDb);
    const tokenHash = hashToken(input.tokenPlaintext, pepper);

    const token = firstRow<TokenRow>(
      await db.query(
        `SELECT id, roster_id, token_hash, status, opened_at, last_attempt_at, failure_count, locked_until
         FROM claim_access_token WHERE token_hash = $tokenHash LIMIT 1; /* redact */`,
        { tokenHash },
      ),
    );

    if (!token?.id) {
      throw new HttpError(401, "claims-open-failed", OPEN_FAILURE_MESSAGE);
    }
    if (token.status !== "active") {
      const status = await inactiveTokenStatus(db, token);
      throw new HttpError(410, `claims-token-${status}`, tokenStatusMessages[status]);
    }

    const lockedUntilMs = asDateMs(token.locked_until);
    if (lockedUntilMs !== null && lockedUntilMs > now) {
      throw new HttpError(429, "claims-token-locked", OPEN_FAILURE_MESSAGE, {
        lockedUntil: toIso(lockedUntilMs),
      });
    }

    const rosterId = idOf(token.roster_id);
    const tokenId = idOf(token.id);
    if (!rosterId || !tokenId) {
      throw new HttpError(401, "claims-open-failed", OPEN_FAILURE_MESSAGE);
    }

    const roster = firstRow<RosterRow>(
      await db.query("SELECT id, name, identity_code FROM $id;", {
        id: new StringRecordId(rosterId),
      }),
    );

    const nameOk = typeof roster?.name === "string" && roster.name.trim() === input.name.trim();
    const identityCode = roster?.identity_code;

    if (!nameOk || typeof identityCode !== "string" || identityCode.trim() !== input.identityCode.trim()) {
      await this.recordFailedAttempt(db, token, now);
      throw new HttpError(401, "claims-open-failed", OPEN_FAILURE_MESSAGE);
    }

    if (await this.isWorkspaceReadOnly(input.workspaceDb)) {
      throw new HttpError(409, "workspace-read-only", FILING_PAUSED);
    }
    await this.initializeOpenSession(db, tokenId, rosterId, identityCode, now);

    const exp = now + SESSION_TTL_MS;
    const sessionToken = encodePortalSession({
      slug: input.slug,
      tokenId,
      rosterId,
      exp,
      pepper,
    });
    return { sessionToken, rosterId, tokenId, exp };
  }

  private async initializeOpenSession(db: ClaimsQueryable, tokenId: string, rosterId: string, identityCode: string, now: number) {
    await db.query(
      `UPDATE $id SET opened_at = IF opened_at = NONE THEN type::datetime($now) ELSE opened_at END,
        last_attempt_at = type::datetime($now),
        failure_count = 0,
        locked_until = NONE,
        updated_at = time::now();`,
      { id: new StringRecordId(tokenId), now: toIso(now) },
    );

    // 确保有申报草稿行（每名册一行）。
    const existing = firstRow<SubmissionRow>(
      await db.query(
        `SELECT id FROM claim_submission WHERE roster_id = $roster LIMIT 1;`,
        { roster: new StringRecordId(rosterId) },
      ),
    );
    if (!existing?.id) {
      await db.query(
        `CREATE claim_submission CONTENT {
          roster_id: $roster,
          identity_code: $identityCode,
          principal: NONE,
          rate_segments: NONE,
          interest_start: NONE,
          interest_end: NONE,
          interest_method: NONE,
          penalty: NONE,
          statement: NONE,
          status: "draft",
          submitted_at: NONE,
          manager_note: NONE,
          created_at: time::now(),
          updated_at: time::now()
        }; /* redact */`,
        {
          roster: new StringRecordId(rosterId),
          identityCode,
        },
      );
    }
  }

  /** 供限速单测直接推进失败计数。 */
  async recordFailedAttemptForTest(db: ClaimsQueryable, token: TokenRow, nowMs: number): Promise<void> {
    await this.recordFailedAttempt(db, token, nowMs);
  }

  private async recordFailedAttempt(db: ClaimsQueryable, token: TokenRow, nowMs: number): Promise<void> {
    const tokenId = idOf(token.id);
    if (!tokenId) return;

    const lastAttemptMs = asDateMs(token.last_attempt_at);
    const prevCount = typeof token.failure_count === "number" ? token.failure_count : 0;
    const inWindow = lastAttemptMs !== null && nowMs - lastAttemptMs <= FAIL_WINDOW_MS;
    const nextCount = inWindow ? prevCount + 1 : 1;
    const lockedUntil = nextCount >= FAIL_THRESHOLD ? toIso(nowMs + LOCK_MS) : null;

    // JS null 传入 Surreal 不会变成 NONE；IF $x = NONE ELSE type::datetime($x)
    // 在 null 上会炸成 500。未锁定时写字面量 NONE，锁定时再传 ISO 字符串。
    if (lockedUntil) {
      await db.query(
        `UPDATE $id SET
          last_attempt_at = type::datetime($now),
          failure_count = $failureCount,
          locked_until = type::datetime($lockedUntil),
          updated_at = time::now();`,
        {
          id: new StringRecordId(tokenId),
          now: toIso(nowMs),
          failureCount: nextCount,
          lockedUntil,
        },
      );
    } else {
      await db.query(
        `UPDATE $id SET
          last_attempt_at = type::datetime($now),
          failure_count = $failureCount,
          locked_until = NONE,
          updated_at = time::now();`,
        {
          id: new StringRecordId(tokenId),
          now: toIso(nowMs),
          failureCount: nextCount,
        },
      );
    }
  }

  verifyPortalSession(input: {
    sessionToken: string | undefined;
    slug: string;
  }): { tokenId: string; rosterId: string; exp: number } {
    const pepper = requirePepper(this.getPepper);
    const session = input.sessionToken ? decodePortalSession(input.sessionToken, pepper) : null;
    if (!session || session.exp <= this.now() || session.slug !== input.slug) {
      throw invalidPortalSession();
    }
    // 会话里的 tokenId 与 URL 令牌在 assertTokenMatchesSession 中核对。
    return { tokenId: session.tokenId, rosterId: session.rosterId, exp: session.exp };
  }

  async assertTokenMatchesSession(input: {
    workspaceDb: string;
    tokenPlaintext: string;
    tokenId: string;
    rosterId: string;
  }): Promise<void> {
    const pepper = requirePepper(this.getPepper);
    const db = await this.getSession(input.workspaceDb);
    const token = firstRow<TokenRow>(
      await db.query(
        `SELECT id, roster_id, token_hash, status FROM $id; /* redact */`,
        { id: new StringRecordId(input.tokenId) },
      ),
    );
    const tokenHash = hashToken(input.tokenPlaintext, pepper);
    if (
      !token
      || token.status !== "active"
      || idOf(token.id) !== input.tokenId
      || idOf(token.roster_id) !== input.rosterId
      || token.token_hash !== tokenHash
    ) {
      throw invalidPortalSession();
    }
  }

  async getClaimsSchedule(input: PortalAccount): Promise<PublicClaimsSchedule> {
    const db = await this.getSession(input.workspaceDb);
    const [claims, employees] = await Promise.all([
      db.query(
        `SELECT id, roster_id, roster_id.name AS creditor_name, identity_code, status, portal_stage, is_late_supplement, supplement_fee_status,
          principal, fixed_interest, penalty, claim_items.nature AS declared_natures,
          (claim_items ?? []).map(|$item| {
            nature: $item.nature, collateral_tag: $item.collateral_tag, priority_claim: $item.priority_claim
          }) AS collateral_items,
          (SELECT version, confirmed_principal, confirmed_interest, confirmed_penalty, unconfirmed_amount,
            item_decisions.nature AS natures FROM ONLY claim_decision WHERE submission_id = $parent.id
            ORDER BY version DESC LIMIT 1) AS decision
         FROM claim_submission WHERE status != "draft" ORDER BY id;`,
      ),
      db.query(
        `SELECT id, employee_name, identity_code, wage_amount, compensation_amount, total_amount, publicity_status
         FROM employee_claim WHERE publicity_status != "draft" ORDER BY id;`,
      ),
    ]);
    const entries = rowsOf<ClaimsScheduleRow>(claims).map((row): PublicClaimsScheduleEntry => {
      const submissionId = String(row.id);
      const decision = row.decision;
      const natures = [...new Set((decision?.natures ?? row.declared_natures ?? []).filter(isClaimNature))];
      const stage = publicClaimStage(row.portal_stage, row.status);
      const isOwnSubmission = String(row.roster_id) === input.rosterId;
      return {
        submissionId,
        isOwnSubmission,
        receiptNo: claimReceiptNo(submissionId, !isOwnSubmission)!,
        collateralSummary: collateralSummary(row.collateral_items),
        creditorName: row.creditor_name || "债权人",
        identityHint: claimIdentityHint(row.identity_code),
        claimNatures: natures.length ? natures : ["ordinary"],
        declaredTotal: roundCents((row.principal ?? 0) + (row.fixed_interest ?? 0) + (row.penalty ?? 0)),
        confirmedTotal: decision
          ? roundCents(decision.confirmed_principal + decision.confirmed_interest + decision.confirmed_penalty) : null,
        unconfirmedTotal: decision?.unconfirmed_amount ?? null,
        stageLabel: stage ? CLAIM_PROGRESS_LABELS[stage] : "已提交",
        stage: stage ?? "submitted",
        isLateSupplement: row.is_late_supplement === true,
        supplementFeeStatus: row.is_late_supplement ? row.supplement_fee_status ?? "unpaid" : null,
      };
    });
    const employeeEntries = rowsOf<EmployeePublicityRow>(employees).map((row): PublicEmployeeClaim => ({
      id: String(row.id),
      employeeName: row.employee_name,
      identityHint: claimIdentityHint(row.identity_code),
      wageAmount: row.wage_amount,
      compensationAmount: row.compensation_amount,
      totalAmount: row.total_amount,
      publicityStatus: row.publicity_status,
    }));
    return {
      entries,
      employeeClaims: {
        entries: employeeEntries,
        totalWage: roundCents(employeeEntries.reduce((sum, row) => sum + row.wageAmount, 0)),
        totalCompensation: roundCents(employeeEntries.reduce((sum, row) => sum + row.compensationAmount, 0)),
        totalAmount: roundCents(employeeEntries.reduce((sum, row) => sum + row.totalAmount, 0)),
      },
    };
  }

  async fileObjection(input: PortalAccount, body: Record<string, unknown>): Promise<ClaimPortalObjection> {
    const { targetSubmissionId, kind, requestedAmount } = body;
    const grounds = typeof body.grounds === "string" ? body.grounds.trim() : "";
    if (!hasPortalRecordId(targetSubmissionId, "claim_submission")
      || (kind !== "self" && kind !== "cross_creditor") || grounds.length === 0 || grounds.length > 4000
      || (requestedAmount != null && (typeof requestedAmount !== "number"
        || requestedAmount < 0 || !Number.isSafeInteger(Math.round(requestedAmount * 100))))) {
      throw new HttpError(400, "claims-objection-invalid", "请核对异议对象、书面理由和请求金额");
    }
    const db = await this.getSession(input.workspaceDb);
    const result = await retryAtomicConflict(() => db.query(
      `CREATE claim_objection SET target_submission_id = $target, objector_roster_id = $roster,
         objector_name = $roster.name, kind = $kind, grounds = $grounds, requested_amount = $amount
       RETURN AFTER; /* redact */`,
      {
        target: new StringRecordId(targetSubmissionId),
        roster: new StringRecordId(input.rosterId),
        kind, grounds,
        amount: typeof requestedAmount === "number" ? roundCents(requestedAmount) : undefined,
      },
    )).catch((cause: unknown) => {
      if (cause instanceof Error && cause.message.includes("claim objection: already open")) {
        throw new HttpError(409, "claims-objection-open", "该债权已有一条您提交的待处理异议");
      }
      if (cause instanceof Error && cause.message.includes("claim objection: ineligible submission")) {
        throw new HttpError(409, "claims-objection-ineligible", "当前申报状态不允许对此债权提出异议");
      }
      throw cause;
    });
    const row = firstRow<ObjectionRow>(result);
    if (!row) throw new HttpError(500, "claims-objection-save-failed", "异议未能保存，请稍后重试");
    return toPublicObjection(row, input.rosterId);
  }

  private async readPayoutAccount(db: ClaimsQueryable, roster: StringRecordId): Promise<CreditorPayoutAccount | null> {
    const row = firstRow<PayoutRow>(await db.query(
      `SELECT account_name, bank_name, account_number, bank_code, updated_at
       FROM creditor_payout_account WHERE roster_id = $roster LIMIT 1;`,
      { roster },
    ));
    return row ? toPublicPayoutAccount(row) : null;
  }

  async getPayoutAccount(input: PortalAccount): Promise<CreditorPayoutAccount | null> {
    return this.readPayoutAccount(await this.getSession(input.workspaceDb), new StringRecordId(input.rosterId));
  }

  async savePayoutAccount(input: PortalAccount, body: Record<string, unknown>): Promise<CreditorPayoutAccount> {
    const accountName = typeof body.accountName === "string" ? body.accountName.trim() : "";
    const bankName = typeof body.bankName === "string" ? body.bankName.trim() : "";
    const accountNumber = typeof body.accountNumber === "string" ? body.accountNumber.replace(/\s/gu, "") : "";
    const bankCode = typeof body.bankCode === "string" ? body.bankCode.trim() : "";
    if (accountName.length === 0 || accountName.length > 256 || bankName.length === 0 || bankName.length > 256
      || !/^\d{5,32}$/u.test(accountNumber) || (bankCode && !/^\d{12}$/u.test(bankCode))
      || (body.bankCode != null && typeof body.bankCode !== "string")) {
      throw new HttpError(400, "claims-payout-account-invalid", "请填写户名、开户行、银行账号及可选的 12 位联行号");
    }
    const db = await this.getSession(input.workspaceDb);
    const write = `INSERT INTO creditor_payout_account {
      roster_id: $roster, account_name: $accountName, bank_name: $bankName,
      account_number: $accountNumber, bank_code: $bankCode
    } ON DUPLICATE KEY UPDATE account_name = $accountName, bank_name = $bankName,
      account_number = $accountNumber, bank_code = $bankCode RETURN AFTER`;
    const tokenRow = input.tokenId ? new StringRecordId(input.tokenId) : undefined;
    const sql = tokenRow ? `BEGIN TRANSACTION;
      LET $active = UPDATE $tokenRow SET updated_at = time::now()
        WHERE roster_id = $roster AND status = "active" RETURN id;
      IF array::len($active) != 1 { THROW "claims-session-invalid"; };
      RETURN (${write});
      COMMIT TRANSACTION; /* redact */` : `${write}; /* redact */`;
    const result = await retryAtomicConflict(() => db.query(sql, {
      roster: new StringRecordId(input.rosterId), accountName, bankName, accountNumber,
      bankCode: bankCode || undefined, tokenRow,
    })).catch((cause: unknown) => {
      if (cause instanceof Error && cause.message.includes("claims-session-invalid")) throw invalidPortalSession();
      throw cause;
    });
    const row = firstRow<PayoutRow>(tokenRow && Array.isArray(result) ? result.slice(-2) : result);
    if (!row) throw new HttpError(500, "claims-payout-account-save-failed", "收款账户未能保存，请稍后重试");
    return toPublicPayoutAccount(row);
  }

  async getSubmission(input: PortalAccount): Promise<{
    submission: ClaimPortalSubmission | null;
    attachments: ClaimPortalAttachment[];
    incompleteAttachmentCount: number;
    supplements: ClaimPortalSupplement[];
    progress: { stage: ClaimProgressStage | null; events: ClaimProgressEvent[] };
    decisions: PublishedClaimDecision[];
    objections: ClaimPortalObjection[];
    transfers: ClaimPortalTransferProvenance[];
    payoutAccount: CreditorPayoutAccount | null;
    caseName: string | null;
  }> {
    const db = await this.getSession(input.workspaceDb);
    const roster = new StringRecordId(input.rosterId);
    const [submissions, transferRecords, caseRow] = await Promise.all([
      db.query("SELECT * FROM claim_submission WHERE roster_id = $roster LIMIT 1;", { roster }),
      db.query(`SELECT original_creditor_name, transferee_name, transfer_amount, notice_date, note, created_at
        FROM claim_transfer_record WHERE roster_id = $roster ORDER BY created_at ASC;`, { roster }),
      readCase(db),
    ]);
    const caseName = caseRow?.case_name || null;
    const transfers = rowsOf<TransferRow>(transferRecords).map((row) => ({
      originalCreditorName: row.original_creditor_name, transfereeName: row.transferee_name,
      transferAmount: row.transfer_amount, noticeDate: row.notice_date, note: row.note ?? null,
    }));
    const submission = firstRow<SubmissionRow>(submissions);
    if (!submission?.id) {
      return {
        submission: null, attachments: [], incompleteAttachmentCount: 0, supplements: [], progress: { stage: null, events: [] },
        decisions: [], objections: [], transfers, caseName, payoutAccount: await this.readPayoutAccount(db, roster),
      };
    }
    const submissionId = idOf(submission.id)!;
    const incomplete = firstRow<{ total: number }>(await db.query(
      'SELECT count() AS total FROM claim_upload_intent WHERE submission_id = $submission AND paper_addition_actor=NONE AND state IN ["pending","retry"] GROUP ALL;',
      { submission: new StringRecordId(submissionId) },
    ).catch((e: unknown) => {
      // Pre-097 databases have no ledger. All other errors remain failures,
      // rather than silently hiding a pending or unreadable upload.
      if (e instanceof Error && e.message === "The table 'claim_upload_intent' does not exist" &&
          "kind" in e && e.kind === "NotFound") return [[]];
      throw e;
    }));
    const attachments = rowsOf<AttachmentRow>(
      await db.query(
        `SELECT id, submission_id, attachment_type, file_name, content_type, byte_size, uploaded_at, created_at
         FROM claim_attachment WHERE submission_id = $submission ORDER BY uploaded_at ASC, id ASC;`,
        { submission: new StringRecordId(submissionId) },
      ),
    );
    // 补充往返：只按本人 submission_id 过滤，债权人可见请求与本人回复；
    // 管理人笔记 / 账面 / 重算快照不在本响应出现。
    const supplements = rowsOf<SupplementRow>(
      await db.query(
        `SELECT id, submission_id, direction, body, actor, created_at, due_at, request_id, attachment_ids
         FROM claim_supplement WHERE submission_id = $submission
         ORDER BY created_at ASC;`,
        { submission: new StringRecordId(submissionId) },
      ),
    );
    const events = rowsOf<{ stage: unknown; created_at: unknown; actor?: string }>(await db.query(
      `SELECT stage, created_at, id, actor FROM claim_progress_event WHERE submission_id = $submission
       ORDER BY created_at ASC, id ASC;`,
      { submission: new StringRecordId(submissionId) },
    )).flatMap((row): ClaimProgressEvent[] => {
      const stage = claimProgressStage(row.stage);
      const time = asDateMs(row.created_at);
      const byCreditor = (stage === "submitted" && !submission.paper_actor) || (stage === "objected" && !row.actor?.startsWith("user:"));
      return stage && time !== null
        ? [{ stage, createdAt: toIso(time), actor: byCreditor ? "本人" : "管理人" }]
        : [];
    });
    const submittedAt = asDateMs(submission.submitted_at);
    if (submittedAt !== null && !events.some((event) => event.stage === "submitted")) {
      events.unshift({ stage: "submitted", actor: submission.paper_actor ? "管理人" : "本人", createdAt: toIso(submittedAt) });
    }
    const decisions = rowsOf<DecisionAmounts & {
      version: number;
      reason: string;
      published_at: unknown;
      item_decisions?: ClaimItemDecision[];
    }>(await db.query(
      `SELECT version, confirmed_principal, confirmed_interest, confirmed_penalty, unconfirmed_amount,
          reason, published_at, item_decisions
       FROM claim_decision WHERE submission_id = $submission ORDER BY version DESC;`,
      { submission: new StringRecordId(submissionId) },
    )).flatMap((row): PublishedClaimDecision[] => {
      const publishedAt = asDateMs(row.published_at);
      if (publishedAt === null) return [];
      return [{
        version: row.version,
        confirmedPrincipal: row.confirmed_principal,
        confirmedInterest: row.confirmed_interest,
        confirmedPenalty: row.confirmed_penalty,
        unconfirmedAmount: row.unconfirmed_amount,
        reason: row.reason,
        publishedAt: toIso(publishedAt),
        ...(row.item_decisions && { itemDecisions: row.item_decisions }),
      }];
    });
    const publicSubmission = this.serializeSubmissionForCreditor(submission);
    if (publicSubmission.paper && submission.paper_sequence) {
      publicSubmission.paper.additions = await paperProgress(db, submission.id, Math.max(0, ...decisions.map(d => d.version)));
    }
    const publicSupplements = supplements.map((row) => this.serializeSupplement(row));
    // 旧版回复可能未更新申报记录，仍从补正往来补齐门户和回执的时间线。
    for (const reply of publicSupplements) {
      if (reply.direction !== "creditor_reply" || !reply.createdAt) continue;
      events.push({ stage: "creditor_reply", createdAt: reply.createdAt, actor: "本人" });
      if (!publicSubmission.updatedAt || reply.createdAt > publicSubmission.updatedAt) {
        publicSubmission.updatedAt = reply.createdAt;
      }
    }
    events.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const [objections, payoutAccount] = await Promise.all([
      db.query(
        `SELECT id, target_submission_id, objector_roster_id, kind,
           IF objector_roster_id = $roster { grounds } ELSE { NONE } AS grounds,
           requested_amount, status, manager_reply, lawsuit_case_no, created_at, replied_at
         FROM claim_objection WHERE objector_roster_id = $roster OR target_submission_id = $submission
         ORDER BY created_at DESC, id DESC;`,
        { roster, submission: new StringRecordId(submissionId) },
      ),
      this.readPayoutAccount(db, roster),
    ]);
    return {
      submission: publicSubmission,
      incompleteAttachmentCount: incomplete?.total ?? 0,
      attachments: attachments.map((row) => this.serializeAttachment(row)),
      supplements: publicSupplements,
      progress: { stage: publicClaimStage(submission.portal_stage, submission.status), events },
      decisions,
      objections: rowsOf<ObjectionRow>(objections).map((row) => toPublicObjection(row, input.rosterId)),
      transfers,
      payoutAccount,
      caseName,
    };
  }

  /**
   * 债权人回复补充要求：追加式日志（direction=creditor_reply），
   * actor 记名册名称便于管理人识别，仅写本人申报名下。
   */
  async addCreditorSupplementReply(input: {
    workspaceDb: string;
    rosterId: string;
    body: string;
    requestId?: unknown;
    attachmentIds?: unknown;
  }): Promise<ClaimPortalSupplement> {
    const body = typeof input.body === "string" ? input.body.trim() : "";
    if (body.length === 0 || body.length > 4000) {
      throw new HttpError(400, "claims-supplement-invalid", "请填写 1 至 4000 字的补正回复");
    }
    const db = await this.getSession(input.workspaceDb);
    const [submissionRows, rosterRows] = await Promise.all([
      db.query(
        `SELECT id, status, portal_stage FROM claim_submission WHERE roster_id = $roster LIMIT 1;`,
        { roster: new StringRecordId(input.rosterId) },
      ),
      db.query(
        `SELECT id, name, identity_code FROM $roster;`,
        { roster: new StringRecordId(input.rosterId) },
      ),
    ]);
    const submission = firstRow<SubmissionRow>(submissionRows);
    const roster = firstRow<RosterRow>(rosterRows);
    if (!submission?.id) {
      throw new HttpError(404, "claims-submission-not-found", "未找到申报记录，请重新进入申报门户");
    }
    const locked = () => new HttpError(409, "claims-submission-locked", "该申报已结案，无法再回复补正要求");
    if (submission.status === "closed" || submission.portal_stage === "final") {
      throw locked();
    }
    const submissionId = new StringRecordId(idOf(submission.id)!);
    const requestId = input.requestId === undefined ? undefined : supplementRecord(input.requestId, "claim_supplement");
    const attachments = input.attachmentIds ?? [];
    if (!Array.isArray(attachments) || attachments.length > 20 || new Set(attachments).size !== attachments.length
        || (attachments.length > 0 && !requestId)) {
      throw new HttpError(400, "claims-supplement-reference-invalid", "补正请求或附件无效");
    }
    const attachmentIds = attachments.map((id: unknown) => supplementRecord(id, "claim_attachment"));
    if (requestId) {
      const request = firstRow(await db.query(
        `SELECT id FROM $request WHERE submission_id = $submission AND direction = "manager_request";`,
        { request: requestId, submission: submissionId },
      ));
      if (!request) throw new HttpError(400, "claims-supplement-reference-invalid", "补正请求或附件无效");
    }
    if (attachmentIds.length > 0) {
      const owned = rowsOf(await db.query(
        `SELECT id FROM claim_attachment WHERE submission_id = $submission AND id INSIDE $attachments;`,
        { attachments: attachmentIds, submission: submissionId },
      ));
      if (owned.length !== attachmentIds.length) {
        throw new HttpError(400, "claims-supplement-reference-invalid", "补正请求或附件无效");
      }
    }
    const actor = typeof roster?.name === "string" && roster.name.length > 0
      ? roster.name
      : (typeof roster?.identity_code === "string" ? roster.identity_code : "债权人");
    const lockedDuringWrite = "claims-supplement-submission-locked";
    const result = await retryAtomicConflict(() => db.query(
      `BEGIN TRANSACTION;
      LET $reply = INSERT INTO claim_supplement {
        submission_id: $submission,
        direction: "creditor_reply",
        body: $body,
        actor: $actor,
        request_id: $request,
        attachment_ids: $attachments,
        created_at: time::now()
      } RETURN AFTER;
      LET $updated = UPDATE $submission SET updated_at = time::now()
        WHERE roster_id = $roster AND status != "closed" AND (portal_stage ?? "") != "final" RETURN id;
      IF array::len($updated) != 1 { THROW "${lockedDuringWrite}"; };
      RETURN $reply;
      COMMIT TRANSACTION;`,
      {
        submission: submissionId,
        roster: new StringRecordId(input.rosterId),
        body,
        actor,
        request: requestId,
        attachments: attachmentIds.length > 0 ? attachmentIds : undefined,
      },
    )).catch((cause: unknown) => {
      if (cause instanceof Error && cause.message.includes(lockedDuringWrite)) throw locked();
      throw cause;
    });
    // 只有 RETURN 语句返回结果行，位于 COMMIT 之前。
    const created = Array.isArray(result) ? firstRow<SupplementRow>(result.slice(-2)) : null;
    if (!created?.id) {
      throw new HttpError(500, "claims-supplement-failed", "回复未能保存，请稍后重试");
    }
    return this.serializeSupplement(created);
  }

  async saveDraft(input: {
    draft: SubmissionDraftInput;
  } & PortalAccount): Promise<ClaimPortalSubmission> {
    const db = await this.getSession(input.workspaceDb);
    const normalized = normalizeDraft(input.draft, (await readCase(db))?.acceptance_date);
    const existing = await this.findSubmissionForWrite(db, input.rosterId);
    if (existing.status === "closed" || existing.portal_stage === "final") {
      throw new HttpError(409, "claims-submission-locked", "当前申报状态不允许修改申报明细");
    }
    if (existing.status !== "draft") {
      throw new HttpError(409, "claims-submission-locked", "已提交的申报请通过「追加/修改申报明细」更新");
    }
    return this.writeSubmission(db, existing, normalized, false, input.tokenId);
  }

  async submit(input: {
    draft?: SubmissionDraftInput;
    lateSupplementAcknowledged?: boolean;
  } & PortalAccount): Promise<ClaimPortalSubmission> {
    const db = await this.getSession(input.workspaceDb);
    const existing = await this.findSubmissionForWrite(db, input.rosterId);
    const firstSubmit = existing.status === "draft";
    if (!firstSubmit && !input.draft) return this.serializeSubmissionForCreditor(existing);
    if (existing.portal_stage === "final" || (!firstSubmit && !canAmendClaim(existing.status, existing.portal_stage))) {
      throw new HttpError(409, "claims-submission-locked", "当前申报状态不允许修改申报明细");
    }
    const savedDraft = {
      ...existing,
      interest_start: toIsoDateTimeString(existing.interest_start),
      interest_end: toIsoDateTimeString(existing.interest_end),
    };
    const caseRow = await readCase(db);
    const normalized = normalizeDraft(input.draft ?? savedDraft, caseRow?.acceptance_date);
    assertSubmissionComplete(normalized);
    const attachments = rowsOf<AttachmentRow>(
      await db.query(
        `SELECT id FROM claim_attachment WHERE submission_id = $submission LIMIT 1;`,
        { submission: new StringRecordId(idOf(existing.id)!) },
      ),
    );
    if (attachments.length < 1) {
      throw new HttpError(400, "claims-submit-needs-attachment", "请至少上传一份申报附件后再提交");
    }
    const filingDeadline = firstSubmit ? caseRow?.filing_deadline ?? (await readFilingAnnouncement(db))?.filing_deadline ?? null : null;
    const lateSupplement = filingDeadline ? isPastFilingDeadline(filingDeadline, this.now(), caseRow?.paper_zone) : undefined;
    if (lateSupplement && input.lateSupplementAcknowledged !== true) {
      throw new HttpError(400, "claims-late-supplement-acknowledgment-required", "请阅读并确认第 56 条逾期补充申报及审查费用承担规则");
    }
    return this.writeSubmission(db, existing, normalized, firstSubmit, input.tokenId, lateSupplement);
  }

  private async findSubmissionForWrite(db: ClaimsQueryable, rosterId: string): Promise<SubmissionRow> {
    const existing = firstRow<SubmissionRow>(await db.query(
      `SELECT * FROM claim_submission WHERE roster_id = $roster LIMIT 1;`,
      { roster: new StringRecordId(rosterId) },
    ));
    if (!existing?.id) {
      throw new HttpError(404, "claims-submission-not-found", "未找到申报记录，请重新进入申报门户");
    }
    if (existing.paper_actor && existing.status === "draft") {
      throw new HttpError(409, "claims-submission-locked", "管理人正在代录，请联系管理人");
    }
    return existing;
  }

  async paper(workspaceDb: string, actor: string, name: string, body: Record<string, unknown>, task?: string) {
    return this.withPinnedSession(workspaceDb, db => paperIntake(db, actor, name, body, this.now(), task));
  }

  private async writeSubmission(
    db: ClaimsQueryable,
    existing: SubmissionRow,
    draft: NormalizedDraft,
    firstSubmit: boolean,
    tokenId?: string,
    lateSupplement?: boolean,
  ): Promise<ClaimPortalSubmission> {
    const changed = () => new HttpError(409, "claims-submission-locked", "申报状态或内容已变化，请刷新后重试");
    // 提交与明细写入共用一次有条件更新；追加申报保留首次提交时间与管理人进度。
    const result = await db.query(
      `UPDATE $id SET
        claim_items = $claimItems,
        principal = $principal,
        fixed_interest = $fixedInterest,
        penalty = $penalty,
        rate_segments = $rateSegments,
        interest_start = $interestStart,
        interest_end = $interestEnd,
        interest_method = $interestMethod,
        statement = $statement,
        ${firstSubmit ? `status = "submitted",
        portal_stage = "submitted",
        portal_stage_by = "creditor",
        is_late_supplement = $lateSupplement,
        supplement_fee_status = IF $lateSupplement = true { supplement_fee_status ?? "unpaid" } ELSE { NONE },
        submitted_at = submitted_at ?? time::now(),` : ""}
        updated_at = time::now()
      WHERE status = $status AND (portal_stage ?? "") != "final" AND updated_at = $updatedAt
        AND ($tokenRow = NONE OR $tokenRow.status = "active")
        AND (SELECT version, item_decisions FROM ONLY claim_decision WHERE submission_id = $id
          ORDER BY version DESC LIMIT 1).item_decisions = NONE
      RETURN AFTER; /* redact */`,
      {
        id: new StringRecordId(idOf(existing.id)!),
        tokenRow: tokenId ? new StringRecordId(tokenId) : undefined,
        status: existing.status,
        updatedAt: existing.updated_at,
        claimItems: toSurrealNone(draft.claim_items),
        principal: toSurrealNone(draft.principal),
        fixedInterest: toSurrealNone(draft.fixed_interest),
        penalty: toSurrealNone(draft.penalty),
        rateSegments: toSurrealNone(draft.rate_segments),
        interestStart: draft.interest_start ? new DateTime(new Date(draft.interest_start).toISOString()) : undefined,
        interestEnd: draft.interest_end ? new DateTime(new Date(draft.interest_end).toISOString()) : undefined,
        interestMethod: toSurrealNone(draft.interest_method),
        statement: toSurrealNone(draft.statement),
        lateSupplement,
      },
    ).catch((cause: unknown) => {
      if (isRetryableConflict(cause)) throw changed();
      if (isWorkbookWriteArchived(cause)) throw new HttpError(409, WORKBOOK_WRITE_ARCHIVED, "当前无法保存申报，请保留填写内容并联系提供链接的管理员。");
      if (isWriteOutcomeUnconfirmed(cause)) throw new HttpError(503, WORKBOOK_WRITE_UNCONFIRMED, "申报保存结果待核对，请勿重复提交。");
      throw cause;
    });
    const updated = firstRow<SubmissionRow>(result);
    if (!updated?.id) throw changed();
    return this.serializeSubmissionForCreditor(updated);
  }

  /**
   * 仅写附件元数据（测试 / 无字节路径）。生产上传走 uploadBytes。
   */
  async registerAttachmentMetadata(input: {
    workspaceDb: string;
    rosterId: string;
    attachmentType: unknown;
    fileName: unknown;
    contentType: unknown;
    byteSize: unknown;
    /** 若提供 storageKey 则写入；否则生成占位键（仅元数据骨架）。 */
    storageKey?: string;
    /** 设为 true 时跳过「必须有附件存储配置」检查（仅单测元数据路径）。 */
    allowWithoutStorageConfig?: boolean;
  }): Promise<ClaimPortalAttachment> {
    if (!input.allowWithoutStorageConfig) {
      requireAttachmentConfig(this.getAttachmentConfig);
    }
    const meta = assertAttachmentMeta({
      attachmentType: input.attachmentType,
      fileName: input.fileName,
      contentType: input.contentType,
      byteSize: input.byteSize,
    });
    const db = await this.getSession(input.workspaceDb);
    const submission = firstRow<SubmissionRow>(
      await db.query(
        `SELECT id, status, portal_stage FROM claim_submission WHERE roster_id = $roster LIMIT 1;`,
        { roster: new StringRecordId(input.rosterId) },
      ),
    );
    if (!submission?.id) {
      throw new HttpError(404, "claims-submission-not-found", "未找到申报记录，请重新进入申报门户");
    }
    if (submission.status === "closed" || submission.portal_stage === "final") {
      throw new HttpError(409, "claims-submission-locked", "该申报已结案，无法再上传附件");
    }
    const submissionId = idOf(submission.id)!;
    const storageKey =
      input.storageKey
      ?? `claims/${input.workspaceDb}/${submissionId}/pending/${encodeURIComponent(meta.fileName)}`;
    const nowIso = toIso(this.now());
    const created = firstRow<AttachmentRow>(
      await db.query(
        `CREATE claim_attachment CONTENT {
          submission_id: $submission,
          attachment_type: $attachmentType,
          file_name: $fileName,
          content_type: $contentType,
          byte_size: $byteSize,
          storage_key: $storageKey,
          uploaded_at: type::datetime($uploadedAt),
          created_at: time::now()
        };`,
        {
          submission: new StringRecordId(submissionId),
          attachmentType: meta.attachmentType,
          fileName: meta.fileName,
          contentType: meta.contentType,
          byteSize: meta.byteSize,
          storageKey,
          uploadedAt: nowIso,
        },
      ),
    );
    if (!created?.id) {
      throw new HttpError(500, "claims-attachment-create-failed", "附件未能登记，请稍后重新上传");
    }
    return this.serializeAttachment(created);
  }

  /** 附件存储配置门：路由在解析请求体之前调用，缺配置即 fail-closed。 */
  assertAttachmentStorageConfigured(): void {
    requireAttachmentConfig(this.getAttachmentConfig);
  }

  async assertUploadDiskHeadroom(requiredBytes: number): Promise<void> {
    const availableBytes = await this.checkDiskSpace().catch(() => NaN);
    if (!Number.isFinite(availableBytes)) {
      throw new HttpError(503, "upload-storage-check-failed", "暂时无法检查服务器存储空间，请稍后重试");
    }
    if (availableBytes < requiredUploadHeadroomBytes(requiredBytes)) {
      console.warn("[claims-portal] upload disk headroom insufficient", {
        requiredBytes,
        availableBytes,
      });
      throw new HttpError(
        507,
        "upload-insufficient-storage",
        "服务器暂存空间不足，请稍后重试",
      );
    }
  }

  /**
   * 上传附件字节到 R2，并写入 claim_attachment 元数据。
   * 缺配置 → 501；无字节 → 400；对象键 claims/{ws}/{submission}/{attachmentId}/{file}。
   */
  async uploadBytes(input: {
    paper?: { actor: string; submission: string; addition?: boolean };
    callerDb?: ClaimsQueryable;
    workspaceDb: string;
    rosterId: string;
    attachmentType: unknown;
    fileName: unknown;
    contentType: unknown;
    byteSize: unknown;
    bytes?: Uint8Array;
    idempotencyKey?: string;
  }): Promise<ClaimPortalAttachment> {
    const config = requireAttachmentConfig(this.getAttachmentConfig);
    // 请求体还包含编码和元数据，附件上限按解码后的字节执行。
    if (input.bytes && input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new HttpError(413, "attachment-too-large", "单个附件不得超过 20MB");
    }
    const meta = assertAttachmentMeta({
      attachmentType: input.attachmentType,
      fileName: input.fileName,
      contentType: input.contentType,
      byteSize: input.byteSize,
    });
    if (!input.bytes || input.bytes.byteLength === 0) {
      throw new HttpError(400, "attachment-bytes-required", "请选择有内容的附件文件");
    }
    if (input.bytes.byteLength !== meta.byteSize) {
      throw new HttpError(400, "claims-attachment-size-mismatch", "附件大小与实际文件不一致，请重新上传");
    }
    if (meta.contentType === "text/plain") assertPlainTextAttachment(input.bytes);

    const upload = async (db: ClaimsQueryable) => {
      const submission = firstRow<SubmissionRow>(
        await db.query(
          `SELECT id, status, portal_stage, paper_actor FROM claim_submission WHERE roster_id = $roster LIMIT 1;`,
          { roster: new StringRecordId(input.rosterId) },
        ),
      );
      if (!submission?.id) {
        throw new HttpError(404, "claims-submission-not-found", "未找到申报记录，请重新进入申报门户");
      }
      if (input.paper ? (input.paper.addition ? !submission.paper_actor || submission.status === "draft"
        : submission.paper_actor !== input.paper.actor || submission.status !== "draft")
        || idOf(submission.id) !== input.paper.submission : submission.paper_actor && submission.status === "draft") {
        throw new HttpError(409, "claims-submission-locked", "无法向该申报上传附件");
      }
      await this.assertUploadDiskHeadroom(input.bytes!.byteLength);
      const row = await uploadRegistered(db, this.createStorage(config), input.workspaceDb, idOf(submission.id)!,
        input.idempotencyKey, meta, input.bytes!,
        !input.paper?.addition && (submission.status === "closed" || submission.portal_stage === "final"),
        input.paper?.addition ? undefined : input.paper?.actor, input.paper?.addition ? input.paper.actor : undefined);
      return this.serializeAttachment(row);
    };
    if (!input.paper?.addition) return this.withPinnedSession(input.workspaceDb, upload);
    if (!input.callerDb) throw new HttpError(403, "claims-portal-scope-mismatch", "需要管理员身份");
    return upload(input.callerDb);
  }

  async reconcileAttachmentWorkspaces(shouldStop: () => boolean): Promise<void> {
    const config = this.getAttachmentConfig();
    if (!config) return;
    const db = await this.getSession("_system");
    const workspaces = rowsOf<string>(await db.query(`SELECT VALUE db_name FROM workspace
      WHERE status IN ['active','archived'] AND !fn::hosted_workspace_write_state(id).read_only;`));
    const storage = this.createStorage(config);
    for (const name of workspaces) {
      if (shouldStop()) return;
      if (typeof name !== "string" || !/^ws_[a-z0-9_]+$/.test(name)) continue;
      try { await this.withPinnedSession(name, wsDb => reconcileUploads(wsDb, storage)); }
      catch { console.warn("[claims-portal] attachment reconciliation deferred"); }
    }
  }

  async managerListSubmissions(input: { workspaceDb: string }): Promise<Array<ClaimPortalSubmission & { managerNote: string | null }>> {
    requirePepper(this.getPepper);
    const db = await this.getSession(input.workspaceDb);
    const rows = rowsOf<SubmissionRow>(
      await db.query(`SELECT * FROM claim_submission ORDER BY updated_at DESC;`),
    );
    return rows.map((row) => ({
      ...this.serializeSubmissionForCreditor(row),
      managerNote: typeof row.manager_note === "string" ? row.manager_note : null,
    }));
  }

  /**
   * 管理人受控下载：经 Hono 代理读对象字节（非永久公开 URL）。
   */
  async managerDownload(input: {
    expectedKey?: string;
    workspaceDb: string;
    attachmentId: string;
  }): Promise<{
    body: Uint8Array;
    contentType: string;
    fileName: string;
    byteSize: number;
  }> {
    const config = requireAttachmentConfig(this.getAttachmentConfig);
    const db = await this.getSession(input.workspaceDb);
    const row = firstRow<AttachmentRow>(
      await db.query(
        `SELECT id, submission_id, attachment_type, file_name, content_type, byte_size, storage_key, uploaded_at, created_at
         FROM $id;`,
        { id: new StringRecordId(input.attachmentId) },
      ),
    );
    if (!row?.id || typeof row.storage_key !== "string" || row.storage_key.length === 0) {
      throw new HttpError(404, "claims-attachment-not-found", "未找到该附件");
    }
    // 对象键必须属于本 workspace，防止跨库串读。
    const expectedPrefix = `claims/${input.workspaceDb}/`;
    if ((input.expectedKey !== undefined && input.expectedKey !== row.storage_key) || !row.storage_key.startsWith(expectedPrefix)) {
      throw new HttpError(403, "claims-attachment-workspace-mismatch", "该附件不属于当前案件");
    }

    const storage = this.createStorage(config);
    const object = await storage.getObject(row.storage_key);
    const fileName = typeof row.file_name === "string" && row.file_name.length > 0
      ? row.file_name
      : "attachment";
    return {
      body: object.body,
      contentType: typeof row.content_type === "string" && row.content_type.length > 0
        ? row.content_type
        : object.contentType,
      fileName,
      byteSize: object.contentLength,
    };
  }

  /** @deprecated 使用 managerDownload；保留别名兼容旧调用。 */
  async managerPresignedDownload(input: {
    workspaceDb: string;
    attachmentId: string;
  }): Promise<{
    body: Uint8Array;
    contentType: string;
    fileName: string;
    byteSize: number;
  }> {
    return this.managerDownload(input);
  }

  private serializeSubmissionForCreditor(row: SubmissionRow): ClaimPortalSubmission {
    return {
      id: idOf(row.id),
      rosterId: idOf(row.roster_id),
      identityCode: typeof row.identity_code === "string" ? row.identity_code : null,
      ...(row.paper_received && row.paper_zone ? { paper: {
        received: row.paper_received, zone: row.paper_zone, review: row.paper_review === true,
      } } : {}),
      claimItems: Array.isArray(row.claim_items) ? row.claim_items : null,
      principal: typeof row.principal === "number" ? row.principal : null,
      fixedInterest: typeof row.fixed_interest === "number" ? row.fixed_interest : null,
      rateSegments: Array.isArray(row.rate_segments) ? row.rate_segments : null,
      interestStart: asDateMs(row.interest_start) !== null ? toIso(asDateMs(row.interest_start)!) : null,
      interestEnd: asDateMs(row.interest_end) !== null ? toIso(asDateMs(row.interest_end)!) : null,
      interestMethod: typeof row.interest_method === "string" ? row.interest_method : null,
      penalty: typeof row.penalty === "number" ? row.penalty : null,
      statement: typeof row.statement === "string" ? row.statement : null,
      status: typeof row.status === "string" ? row.status : null,
      portalStage: claimProgressStage(row.portal_stage),
      ...(row.is_late_supplement && {
        isLateSupplement: true,
        supplementFeeStatus: row.supplement_fee_status ?? null,
        supplementFeeNote: row.supplement_fee_note ?? null,
      }),
      submittedAt: asDateMs(row.submitted_at) !== null ? toIso(asDateMs(row.submitted_at)!) : null,
      createdAt: asDateMs(row.created_at) !== null ? toIso(asDateMs(row.created_at)!) : null,
      updatedAt: asDateMs(row.updated_at) !== null ? toIso(asDateMs(row.updated_at)!) : null,
    };
  }

  private serializeSupplement(row: SupplementRow): ClaimPortalSupplement {
    return {
      id: idOf(row.id),
      submissionId: idOf(row.submission_id),
      direction: typeof row.direction === "string" ? row.direction : null,
      body: typeof row.body === "string" ? row.body : null,
      actor: row.direction === "manager_request" ? "管理人" : typeof row.actor === "string" ? row.actor : null,
      createdAt: asDateMs(row.created_at) !== null ? toIso(asDateMs(row.created_at)!) : null,
      dueAt: asDateMs(row.due_at) !== null ? toIso(asDateMs(row.due_at)!) : null,
      requestId: idOf(row.request_id),
      attachmentIds: Array.isArray(row.attachment_ids) ? row.attachment_ids.flatMap((value: unknown) => idOf(value) ?? []) : [],
    };
  }

  private serializeAttachment(row: AttachmentRow): ClaimPortalAttachment {
    return {
      id: idOf(row.id),
      submissionId: idOf(row.submission_id),
      attachmentType: isClaimAttachmentType(row.attachment_type) ? row.attachment_type : null,
      fileName: typeof row.file_name === "string" ? row.file_name : null,
      contentType: typeof row.content_type === "string" ? row.content_type : null,
      byteSize: typeof row.byte_size === "number" ? row.byte_size : null,
      uploadedAt: asDateMs(row.uploaded_at) !== null ? toIso(asDateMs(row.uploaded_at)!) : null,
      createdAt: asDateMs(row.created_at) !== null ? toIso(asDateMs(row.created_at)!) : null,
    };
  }
}

export { FAIL_THRESHOLD, FAIL_WINDOW_MS, LOCK_MS, OPEN_FAILURE_MESSAGE, MAX_ATTACHMENT_BYTES } from "./constants";
