// 测试物料自助（运营 MCP test_kit_* 工具的服务层）。
//
// 持 test.provision 的 agent 只能在「自己开的测试账号」范围内操作：
//   - provision：经代办开通（InviteService）新建 IdP 用户 + trial workspace + 小额 AI 额度，
//     登记为 test_subject（origin = test-kit:<agent>），一次性返回激活链接（密码由激活页设置）。
//   - status：查询开通进度，完成后一次性收取激活链接。
//   - reissue_login / list / add_member / purge：只作用于本 agent 开的账号。
//
// 生命周期（刻意不做续跑）：
//   - 账号身份 = 邮箱。代办开通的幂等键只由邮箱派生，任何 agent 并发用同一邮箱都收敛到同一行；
//     行归先占到的 agent，其他 agent 一律 not_owned。开通前确认产品与 IdP 都没有这个邮箱。
//   - 只登记「本行建出的用户」：完成时 outcome=created，或 InviteService 在新建用户后立即落到行上的
//     idp_user_id。绝不按邮箱回查 IdP 认领用户。
//   - 明确执行失败的测试开通由 reaper 自动清理；中断行不续跑，继续沿用「收养」：
//     有 idp_user_id 就把该用户登记为测试主体（到期锚定行 created_at + 30 天），交给 reaper 清掉
//     它留下的 workspace 等产物；邮箱作废。没有 idp_user_id 说明还没建出用户，无产物可清。
//   - 清理（手动 purge 或失败开通自动 reaper）给开通行打 test_kit_purged_at，对账不再登记回来。

import { DateTime, StringRecordId } from "surrealdb";
import { createOpsInvitationSchema, type CreateOpsInvitation } from "@surreal-ck/shared";
import { stableSha256 } from "../quota/canonical";
import { consumeFixtureLogin, fixtureLoginRevision, issueFixtureLogin } from "./login-link-store";
import type { InviteResult, InviteService } from "../invitations/invite-service";
import { TEST_KIT_KEY_PREFIX, TEST_KIT_STALE_MS, testKitInviteKey } from "./provision-state";
import { InviteError } from "../invitations/invite-service";
import type { MemberManager } from "../workspaces/member-manager";
import { findTestSubject, isExpired, type Queryable } from "../test-subjects/store";
import { setTrialEligibility } from "../workspaces/pro-trial-store";
import { renewSubjectTransaction } from "./renewal-transaction";
import { computeTestSubjectPreflight, lookupSubjectsByEmail } from "../test-subjects/preflight";
import { purgeResidueAlertsEnabled } from "../test-subjects/purge-residue-patrol";
import { bestEffortDisableIdpUser, preflightLegacyPurgeWorkspaces, PurgeIncompleteTransientError, purgeFailedTestKitInvitation, purgeTestSubject, purgeTestWorkspace, scrubWorkspaceUserRows, type TestSubjectReaperDeps } from "../test-subjects/reaper";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { dateTimeTimestamp } from "../db/surreal-values";
import { DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION } from "../env";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE } from "../workspaces/provisioning-conflict";
import { isProtectedFixtureEmail, normalizeProtectedEmails } from "./protected-fixtures";

export class TestKitError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
    this.name = "TestKitError";
  }
}


export type TestKitActor = Readonly<{ subject: string; kind?: string; capabilities: readonly string[] }>;

export const TEST_KIT_TTL_DAYS = 2;
const LEGACY_TTL_DAYS = 30;
const DEFAULT_TTL_HOURS = TEST_KIT_TTL_DAYS * 24;

export function provisionTtlHours(value: unknown): number {
  if (value === undefined) return DEFAULT_TTL_HOURS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > DEFAULT_TTL_HOURS) {
    throw new TestKitError("invalid_request", "ttlHours 必须为 1 至 48 的整数，只能缩短有效期");
  }
  return value;
}
export const TEST_KIT_AI_AMOUNT = 100;
const DAY_MS = 86_400_000;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const NATIVE_CHAT_TEST_ORIGIN = "native-chat-test";

export type TestKitDeps = Readonly<{
  invites: Pick<InviteService, "provision" | "get" | "collect">;
  members: Pick<MemberManager, "addMember">;
  getSystemDb: () => Promise<Queryable>;
  /** 身份系统按邮箱查用户（仅用于开通前查重）；查不到返回 null，不可用时抛错。 */
  idpFindUser: (email: string) => Promise<{ id: string; status?: string } | null>;
  reaperDeps: () => Promise<TestSubjectReaperDeps>;
  /** 整串匹配、忽略大小写；未配置 = 自助开通关闭。 */
  emailPattern?: string;
  maxActive?: number;
  expirySweepRequested?: boolean;
  /** 受保护夹具邮箱（忽略大小写）；purge 默认拒绝，显式 force=true 才允许。 */
  protectedEmails?: readonly string[];
  protectedSubjects?: readonly string[];
  protectedSlugs?: readonly string[];
  idpLoginChallengeActive?: (loginChallenge: string) => Promise<boolean>;
  quotaPlanRevisionId?: string;
  now?: () => Date;
}>;

type InviteRow = {
  key: string;
  operator: string;
  email: string;
  status: string;
  errorCode: string | null;
  cancelState: string | null;
  cancelError: string | null;
  createdAtMs: number;
  ttlHours: number | null;
  completedAtMs: number;
  executionUntilMs: number;
  /** InviteService 新建 IdP 用户后立即落下的用户 id（= 本行建出的用户）。 */
  idpUserId: string | null;
  purged: boolean;
  managed: boolean;
  /** 试用就绪开通（无工作区）：完成后须确保个人计费账户 + 试用资格。 */
  trialReady: boolean;
  resumed: boolean;
  recoveryBlocked: string | null;
  /** 已按失败/中断收养：对外终态恒为 failed，之后哪怕后台执行完成也不改口。 */
  adopted: boolean;
};

function rows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) return [];
  return result[0] as Record<string, unknown>[];
}

function iso(value: unknown): string | null {
  const ms = dateTimeTimestamp(value);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 2)}…@${domain}`;
}

function emailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const domain = email.split("@")[1]?.trim().toLowerCase();
  return domain || null;
}

function isInternalQaDomain(domain: string | null): boolean {
  return domain === "qa.maplayer.top";
}

function assertPreserveIdpAllowed(email: string | null): string {
  const domain = emailDomain(email);
  if (!domain || isInternalQaDomain(domain)) {
    throw new TestKitError("preserve_idp_not_allowed", "保留 IdP 用户只允许用于非 qa.maplayer.top 邮箱的测试主体");
  }
  return domain;
}

async function hasPreserveIdpAudit(db: Queryable, subject: string): Promise<boolean> {
  return rows(await db.query(
    `SELECT id FROM test_subject_purge_audit WHERE subject = $subject AND action = "idp_user_preserved" LIMIT 1;`,
    { subject },
  )).length > 0;
}

async function countRows(db: Queryable, sql: string, params?: Record<string, unknown>): Promise<number> {
  return Number(rows(await db.query(sql, params))[0]?.n ?? 0);
}

async function billingRefsForSubject(db: Queryable, subject: string): Promise<{
  refs: Set<string>;
  roles: Map<string, { role: unknown; status: unknown }>;
}> {
  const refs = new Set<string>();
  const roles = new Map<string, { role: unknown; status: unknown }>();
  for (const membership of rows(await db.query(
    `SELECT billing_account, role, status FROM billing_account_member WHERE subject = $subject;`,
    { subject },
  ))) {
    const ref = String(membership.billing_account ?? "");
    if (!ref) continue;
    refs.add(ref);
    roles.set(ref, { role: membership.role, status: membership.status });
  }
  const personal = rows(await db.query(
    `SELECT id FROM billing_account WHERE account_key = $key LIMIT 1;`,
    { key: `personal:${subject}` },
  ))[0];
  if (personal?.id) refs.add(String(personal.id));
  return { refs, roles };
}

async function paymentEvidenceCounts(db: Queryable, billingRef: string): Promise<{
  billingTransactionCount: number;
  billingSubscriptionCount: number;
  paddleCheckoutClaimCount: number;
}> {
  const bid = new StringRecordId(billingRef);
  const [billingTransactionCount, billingSubscriptionCount, paddleCheckoutClaimCount] = await Promise.all([
    countRows(db, `SELECT count() AS n FROM billing_transaction WHERE quota_claim.billing_account = $bid GROUP ALL;`, { bid }),
    countRows(db, `SELECT count() AS n FROM billing_subscription WHERE quota_claim.billing_account = $bid GROUP ALL;`, { bid }),
    countRows(db, `SELECT count() AS n FROM paddle_checkout_claim WHERE billing_account = $bid GROUP ALL;`, { bid }),
  ]);
  return { billingTransactionCount, billingSubscriptionCount, paddleCheckoutClaimCount };
}

async function assertNoPaymentEvidence(db: Queryable, subject: string): Promise<void> {
  const { refs } = await billingRefsForSubject(db, subject);
  for (const ref of refs) {
    const counts = await paymentEvidenceCounts(db, ref);
    if (counts.billingTransactionCount + counts.billingSubscriptionCount + counts.paddleCheckoutClaimCount > 0) {
      throw new TestKitError("billing_evidence_present", "该主体计费账户存在支付/认领关联记录，已停止 purge；请人工复核");
    }
  }
}

function str(args: Record<string, unknown>, name: string, required = true): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new TestKitError("invalid_request", `${name} 必填`);
    return undefined;
  }
  if (typeof value !== "string") throw new TestKitError("invalid_request", `${name} 必须是字符串`);
  return value.trim();
}

const INVITE_ROW_FIELDS = "idempotency_key, operator_subject, email, status, error_code, created_at, test_kit_ttl_hours, completed_at, execution_until, idp_user_id, test_kit_purged_at, test_kit_adopted_at, test_kit_managed, trial_ready, test_kit_cancel_state, test_kit_cancel_error, provisioning_recovery_attempts, provisioning_recovery_blocked";

function toInviteRow(row: Record<string, unknown>): InviteRow {
  return {
    key: String(row.idempotency_key),
    operator: String(row.operator_subject),
    email: String(row.email),
    status: String(row.status),
    errorCode: typeof row.error_code === "string" ? row.error_code : null,
    cancelState: typeof row.test_kit_cancel_state === "string" ? row.test_kit_cancel_state : null,
    cancelError: typeof row.test_kit_cancel_error === "string" ? row.test_kit_cancel_error : null,
    createdAtMs: dateTimeTimestamp(row.created_at),
    ttlHours: typeof row.test_kit_ttl_hours === "number" ? row.test_kit_ttl_hours : null,
    completedAtMs: dateTimeTimestamp(row.completed_at),
    executionUntilMs: dateTimeTimestamp(row.execution_until),
    idpUserId: typeof row.idp_user_id === "string" && row.idp_user_id.length > 0 ? row.idp_user_id : null,
    purged: dateTimeTimestamp(row.test_kit_purged_at) > 0,
    managed: row.test_kit_managed === true,
    trialReady: row.trial_ready === true,
    resumed: Number(row.provisioning_recovery_attempts ?? 0) > 0,
    recoveryBlocked: typeof row.provisioning_recovery_blocked === "string" ? row.provisioning_recovery_blocked : null,
    adopted: dateTimeTimestamp(row.test_kit_adopted_at) > 0,
  };
}

export class TestKitService {
  private readonly now: () => Date;
  private readonly maxActive: number;
  private readonly emailRe: RegExp | null;
  private readonly protectedEmails: ReadonlySet<string>;

  constructor(private readonly deps: TestKitDeps) {
    this.now = deps.now ?? (() => new Date());
    this.maxActive = deps.maxActive ?? 10;
    this.protectedEmails = normalizeProtectedEmails(deps.protectedEmails);
    let re: RegExp | null = null;
    if (deps.emailPattern) {
      try { re = new RegExp(`^(?:${deps.emailPattern})$`, "iu"); } catch { re = null; }
    }
    this.emailRe = re;
  }

  static originFor(agentSubject: string): string {
    return `test-kit:${agentSubject}`;
  }

  private systemDb(): Queryable {
    return {
      query: (sql, params) => retryAtomicConflict(async () => (await this.deps.getSystemDb()).query(sql, params)),
    };
  }

  rules(actor: TestKitActor) {
    this.authorize(actor);
    return {
      enabled: this.emailRe !== null,
      emailPattern: this.emailRe ? this.deps.emailPattern : null,
      maxActive: this.maxActive,
      ttlDays: TEST_KIT_TTL_DAYS,
      defaultTtlHours: DEFAULT_TTL_HOURS,
      purgeResidueAlertsMode: purgeResidueAlertsEnabled(process.env.TEST_KIT_PURGE_RESIDUE_ALERTS) ? "on" as const : "off" as const,
      expirySweepMode: this.deps.expirySweepRequested ? "requested" : "off", // requested still requires the exact approved hold fingerprint
      minTtlHours: 1,
      plan: "trial",
      aiAllowance: TEST_KIT_AI_AMOUNT,
      origin: TestKitService.originFor(actor.subject),
      protectedFixtures: this.protectedEmails.size,
      note: "每个测试账号用一个新别名；若开通返回可重试的事务冲突，请用原请求重试。",
    };
  }

  async provision(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const ttlHours = provisionTtlHours(args.ttlHours);
    const emailRe = this.requireEnabled();
    const email = str(args, "email")!.toLowerCase();
    if (!EMAIL_RE.test(email) || !emailRe.test(email)) {
      throw new TestKitError("email_not_allowed", `邮箱不在测试物料允许范围内（须整串匹配 ${this.deps.emailPattern}）`);
    }
    const key = testKitInviteKey(email);
    const db = this.systemDb();
    const found = await this.inviteRow(db, key);
    const existing = found ? this.own(actor, found) : null;
    const canResume = existing?.status === "failed" && (existing.errorCode === INVITE_PROVISIONING_CONFLICT || existing.errorCode === INVITE_PROVISIONING_REPAIR)
      || existing?.status === "processing" && existing.managed && existing.executionUntilMs > 0 && existing.executionUntilMs <= this.now().getTime();
    if (existing && (!canResume || existing.purged)) {
      return this.report(actor, db, existing);
    }

    const trialReady = args.trialReady === true;
    const displayName = str(args, "displayName")!;
    const workspaceSlug = str(args, "workspaceSlug")!;
    const workspaceName = str(args, "workspaceName", false) ?? displayName;
    if (displayName.length > 80 || workspaceName.length > 80) throw new TestKitError("invalid_request", "displayName/workspaceName 最长 80 字");
    if (!SLUG_RE.test(workspaceSlug)) throw new TestKitError("invalid_request", "workspaceSlug 须为小写 kebab-case，2–40 字符");

    if (!existing) {
      await this.reconcile(actor, db);
      const active = await this.activeCount(db, actor);
      if (active >= this.maxActive) {
        throw new TestKitError("limit_reached", `未到期/开通中测试账号已有 ${active} 个（上限 ${this.maxActive}），先用 test_kit_purge 清理不用的`);
      }
      if ((await lookupSubjectsByEmail(db, email)).length > 0) {
        throw new TestKitError("email_in_use", "该邮箱已属于既有账号；测试物料只开新账号，请换一个未用过的邮箱");
      }
      const slugOwner = rows(await db.query(`SELECT VALUE owner_subject FROM workspace WHERE slug = $slug LIMIT 1;`, { slug: workspaceSlug }))[0];
      if (slugOwner !== undefined) throw new TestKitError("slug_taken", "workspaceSlug 已被占用，换一个");
      let idpHas: { id: string } | null;
      try {
        idpHas = await this.deps.idpFindUser(email);
      } catch {
        throw new TestKitError("idp_unavailable", "身份系统暂不可用，稍后重试");
      }
      if (idpHas) throw new TestKitError("email_in_use", "该邮箱在身份系统已有账号（含清理过的测试账号）；请换一个未用过的邮箱");
    }

    const parsed = createOpsInvitationSchema.safeParse({
      email,
      displayName,
      workspaceSlug,
      workspaceName,
      ...(trialReady ? { trialReady: true } : {}),
      planKey: "trial",
      quotaPlanRevisionId: this.deps.quotaPlanRevisionId ?? DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION,
      aiAllowance: {
        amount: TEST_KIT_AI_AMOUNT,
        expiresAt: new Date((existing?.createdAtMs || this.now().getTime()) + ((existing?.ttlHours ?? ttlHours) / 24 + 1) * DAY_MS).toISOString(),
        label: "测试物料 AI 额度",
      },
      reason: `test-kit: agent ${actor.subject} 自助开通测试账号`,
      idempotencyKey: key,
    });
    if (!parsed.success) throw new TestKitError("invalid_request", "开通参数超出代办开通契约限制");
    const input: CreateOpsInvitation = parsed.data;
    let result: InviteResult | null;
    try {
      // 代办开通内部的权益分配以 subscription.manage 执行；对外能力仍只有 test.provision，
      // 输入已收窄到 trial/小额度/受限邮箱，审计行 operator_subject 记为该 agent。
      result = await this.deps.invites.provision({ subject: actor.subject, capabilities: ["subscription.manage"] }, input, { testKit: true, ttlHours });
    } catch (error) {
      if (error instanceof InviteError && error.code === INVITE_PROVISIONING_CONFLICT) {
        throw new TestKitError(error.code, error.message, true);
      }
      if (existing && error instanceof InviteError) throw new TestKitError(error.code, error.message);
      // 失败已落库（或别人抢先占了该邮箱的行）：按行的现状汇报，所有权照常校验。
      const row = await this.inviteRow(db, key).catch(() => null);
      if (row) return this.report(actor, db, this.own(actor, row));
      if (error instanceof InviteError) throw new TestKitError(error.code, error.message);
      throw error;
    }
    const row = await this.inviteRow(db, key).catch(() => null);
    const activationUrl = result.delivery?.activationUrl ?? null;
    if (!row && !activationUrl) return this.processing(email);
    if (!row) return this.fallback(result, activationUrl);
    if (row.status === "failed" && (row.errorCode === INVITE_PROVISIONING_CONFLICT || row.errorCode === INVITE_PROVISIONING_REPAIR)) {
      return this.report(actor, db, this.own(actor, row));
    }
    return this.settleAndCollect(actor, db, this.own(actor, row), result, activationUrl);
  }

  async status(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const email = str(args, "email")!.toLowerCase();
    const db = this.systemDb();
    const row = await this.inviteRow(db, testKitInviteKey(email));
    if (!row) throw new TestKitError("not_found", "本 agent 没有该邮箱的开通记录");
    return this.report(actor, db, this.own(actor, row), false);
  }

  async list(actor: TestKitActor) {
    this.authorize(actor);
    const db = this.systemDb();
    await this.reconcile(actor, db);
    const subjects = rows(await db.query(
      `SELECT subject, email, expires_at FROM test_subject WHERE origin = $origin ORDER BY expires_at;`,
      { origin: TestKitService.originFor(actor.subject) },
    ));
    const now = this.now();
    const out = [] as Record<string, unknown>[];
    for (const row of subjects) {
      const workspaces = rows(await db.query(
        `SELECT workspace.slug AS slug, role FROM user_workspace_index WHERE subject = $subject;`,
        { subject: row.subject },
      ));
      out.push({
        subject: row.subject,
        email: row.email ?? null,
        expiresAt: iso(row.expires_at),
        expired: isExpired({ expires_at: row.expires_at as string }, now),
        workspaces: workspaces.map((w) => ({ slug: w.slug ?? null, role: w.role ?? null })),
      });
    }
    const inFlight = (await this.pendingRows(db, actor))
      .map((row) => row.cancelState === "failed"
        ? this.reportCancelFailure(row)
        : { email: row.email, status: row.status, next: "稍后用该 email 调 test_kit_status" });
    return { maxActive: this.maxActive, subjects: out, inFlight };
  }

  /** 只读盘点本 agent 名下测试主体：workspace 元数据、成员索引计数与业务库表计数。
   * 不返回业务行内容、附件字节、链接 token 或完整邮箱；供 purge 前判断是否为真实客户数据。 */
  async inspect(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    let subject = str(args, "subject")!;
    const db = this.systemDb();
    let row = await findTestSubject(db, subject);
    if (!row && args.includeUnowned === true && subject.length >= 8 && subject.length < 36) {
      const matches = rows(await db.query(
        `SELECT subject FROM test_subject WHERE string::starts_with(subject, $prefix) LIMIT 2;`,
        { prefix: subject },
      ));
      if (matches.length === 1) {
        subject = String(matches[0]?.subject);
        row = await findTestSubject(db, subject);
      }
    }
    const mine = row?.origin === TestKitService.originFor(actor.subject);
    const unownedRegistry = row !== null && (row.origin == null || !row.origin.startsWith("test-kit:"));
    if (!row || (!mine && !(args.includeUnowned === true && unownedRegistry))) {
      throw new TestKitError("not_owned", "只能盘点本 agent 开的测试账号；运营登记主体须显式 includeUnowned=true");
    }
    const owned = rows(await db.query(
      `SELECT id, slug, name, db_name, status, test_expires_at FROM workspace WHERE owner_subject = $subject ORDER BY slug;`,
      { subject },
    ));
    const memberships = rows(await db.query(
      `SELECT workspace.slug AS slug, role FROM user_workspace_index WHERE subject = $subject;`,
      { subject },
    ));
    const { refs: billingRefs, roles: billingRoles } = await billingRefsForSubject(db, subject);
    const billingAccounts = [] as Record<string, unknown>[];
    for (const ref of [...billingRefs].sort()) {
      const account = rows(await db.query(
        `SELECT account_key, kind, status FROM billing_account WHERE id = $bid LIMIT 1;`,
        { bid: new StringRecordId(ref) },
      ))[0];
      if (!account) continue;
      const bid = new StringRecordId(ref);
      const memberCount = Number(rows(await db.query(
        `SELECT count() AS n FROM billing_account_member WHERE billing_account = $bid GROUP ALL;`,
        { bid },
      ))[0]?.n ?? 0);
      const subscriptionCount = Number(rows(await db.query(
        `SELECT count() AS n FROM quota_subscription WHERE billing_account = $bid GROUP ALL;`,
        { bid },
      ))[0]?.n ?? 0);
      const evidenceCounts = await paymentEvidenceCounts(db, ref);
      billingAccounts.push({
        accountKey: account.account_key ?? null,
        kind: account.kind ?? null,
        status: account.status ?? null,
        memberRole: billingRoles.get(ref)?.role ?? null,
        memberStatus: billingRoles.get(ref)?.status ?? null,
        memberCount,
        subscriptionCount,
        ...evidenceCounts,
      });
    }
    const deps = await this.deps.reaperDeps();
    const workspaces = [] as Record<string, unknown>[];
    for (const workspace of owned) {
      const wid = workspace.id;
      const memberCount = Number(rows(await db.query(
        `SELECT count() AS n FROM user_workspace_index WHERE workspace = $wid GROUP ALL;`,
        { wid },
      ))[0]?.n ?? 0);
      const tableCounts = [] as { table: string; rows: number }[];
      let inspectError: string | null = null;
      const dbName = typeof workspace.db_name === "string" ? workspace.db_name : "";
      if (deps.workspaceDb && dbName.length > 0) {
        try {
          const workspaceDb = await deps.workspaceDb(dbName);
          const catalogResult = await workspaceDb.query(`RETURN (INFO FOR DB).tables;`);
          const catalog = (Array.isArray(catalogResult) ? catalogResult[0] : undefined) as Record<string, unknown> | undefined;
          const names = Object.keys(catalog ?? {}).filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)).sort().slice(0, 100);
          for (const table of names) {
            const counted = rows(await workspaceDb.query(`SELECT count() AS n FROM \`${table}\` GROUP ALL;`));
            tableCounts.push({ table, rows: Number(counted[0]?.n ?? 0) });
          }
        } catch (error) {
          inspectError = error instanceof Error ? error.name : "NonError";
        }
      } else {
        inspectError = "workspace_db_unavailable";
      }
      const nonemptyTables = tableCounts.filter((entry) => entry.rows > 0);
      workspaces.push({
        slug: workspace.slug ?? null,
        name: workspace.name ?? null,
        status: workspace.status ?? null,
        testExpiresAt: iso(workspace.test_expires_at),
        memberCount,
        tableCount: tableCounts.length,
        nonemptyTables: nonemptyTables.slice(0, 80),
        totalRows: tableCounts.reduce((sum, entry) => sum + entry.rows, 0),
        ...(inspectError ? { inspectError } : {}),
      });
    }
    return {
      subject,
      emailMasked: maskEmail(row.email),
      expiresAt: iso(row.expires_at),
      origin: row.origin,
      ownership: mine ? "agent" : "unowned_registry",
      purgeInProgress: row.purge_in_progress === true,
      purgeStep: row.purge_step ?? null,
      purgeError: row.purge_error ?? null,
      workspaces,
      memberships: memberships.map((membership) => ({ slug: membership.slug ?? null, role: membership.role ?? null })),
      billingAccounts,
    };
  }

  async addMember(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const workspaceSlug = str(args, "workspaceSlug")!;
    const email = str(args, "email")!.toLowerCase();
    const isAdmin = args.isAdmin === true;
    const mine = TestKitService.originFor(actor.subject);
    const db = this.systemDb();
    const now = this.now();
    const ws = rows(await db.query(
      `SELECT id, owner_subject, test_expires_at FROM workspace WHERE slug = $slug LIMIT 1;`,
      { slug: workspaceSlug },
    ))[0];
    if (!ws) throw new TestKitError("not_found", "workspace 不存在");
    if (!(dateTimeTimestamp(ws.test_expires_at) > now.getTime())) throw new TestKitError("not_test_workspace", "只能操作已登记到期清理的测试 workspace");
    const owner = typeof ws.owner_subject === "string" ? await findTestSubject(db, ws.owner_subject) : null;
    if (!owner || isExpired(owner, now)) throw new TestKitError("not_test_workspace", "该 workspace 的所有者不是未到期测试账号");
    const ownerIsMine = owner.origin === mine;
    // 别的 agent 开的账号不碰；运营登记的测试账号（非 test-kit 来源）的 workspace 可以加入，但只能做普通成员。
    if (!ownerIsMine && typeof owner.origin === "string" && owner.origin.startsWith("test-kit:")) {
      throw new TestKitError("not_owned", "该 workspace 属于其他 agent 开的测试账号");
    }
    if (isAdmin && !ownerIsMine) throw new TestKitError("not_owned", "只有本 agent 开的 workspace 才能加管理员");
    const member = rows(await db.query(
      `SELECT subject, expires_at FROM test_subject WHERE origin = $origin AND email != NONE AND string::lowercase(email) = $email;`,
      { email, origin: mine },
    )).find((row) => !isExpired({ expires_at: row.expires_at as string }, now));
    // 复制邀请链会产生新 IdP 用户：允许本 agent 在自己拥有的测试 workspace 中
    // 直接邀请一个尚未开通的新别名，并把由此建出的用户登记回本 agent 的测试主体。
    // 对既有 IdP 用户仍坚持“先 test_kit_provision”，防止把正式/他人账号收养进清理链。
    const membership = member ? undefined : rows(await db.query(
      `SELECT subject, idp_user_id FROM user_workspace_index WHERE workspace = $workspace AND email = $email AND disabled_at = NONE LIMIT 1;`,
      { workspace: ws.id, email },
    ))[0];
    const adoptableIdpUserId = typeof membership?.idp_user_id === "string" ? membership.idp_user_id : null;
    if (!member) {
      if (!ownerIsMine) throw new TestKitError("not_test_subject", "被加入的邮箱必须是本 agent 开的未到期测试账号（先用 test_kit_provision 开通）");
      const emailRe = this.requireEnabled();
      if (!EMAIL_RE.test(email) || !emailRe.test(email)) {
        throw new TestKitError("email_not_allowed", `邮箱不在测试物料允许范围内（须整串匹配 ${this.deps.emailPattern}）`);
      }
      if (!adoptableIdpUserId) {
        const active = await this.activeCount(db, actor);
        if (active >= this.maxActive) {
          throw new TestKitError("limit_reached", `未到期/开通中测试账号已有 ${active} 个（上限 ${this.maxActive}），先用 test_kit_purge 清理不用的`);
        }
      }
      let idpHas: { id: string } | null;
      try {
        idpHas = await this.deps.idpFindUser(email);
      } catch {
        throw new TestKitError("idp_unavailable", "身份系统暂不可用，稍后重试");
      }
      if (idpHas && !adoptableIdpUserId) {
        throw new TestKitError("email_in_use", "该邮箱在身份系统已有账号；测试物料只能收养本次复制邀请新建的用户");
      }
    }
    const result = await this.deps.members.addMember({
      callerSubject: String(ws.owner_subject),
      slug: workspaceSlug,
      email,
      displayName: str(args, "displayName", false),
      isAdmin,
      ...(member ? {} : { idpCancellationToken: crypto.randomUUID() }),
    });
    if (result.kind === "workspace-not-found") throw new TestKitError("not_found", "workspace 不存在");
    if (result.kind === "forbidden") throw new TestKitError("forbidden", "workspace 所有者已不是管理员，无法代加成员");
    if (result.kind === "seat-limit-reached") {
      throw new TestKitError("member-seat-limit-reached", `当前有 ${result.memberCount} 位成员，付费席位上限为 ${result.seatLimit}。`);
    }
    if (result.kind === "idp-unavailable") throw new TestKitError("idp_unavailable", "身份系统暂不可用，未创建邀请", true);
    if (result.kind === "idp-user-disabled") throw new TestKitError("email_in_use", "该邮箱对应账号已停用，不能作为测试邀请对象");
    let memberSubject = member?.subject as string | undefined;
    if (!member) {
      memberSubject = (result.kind === "added" ? result.idpUserId : undefined) ?? adoptableIdpUserId ?? undefined;
      if (!memberSubject) throw new TestKitError("email_in_use", "该邮箱不是本次复制邀请新建的用户，不能收养为测试物料");
      await db.query(
        `INSERT INTO test_subject { subject: $subject, email: $email, expires_at: $expiresAt, origin: $origin };`,
        {
          subject: memberSubject,
          email,
          expiresAt: new DateTime(new Date(now.getTime() + TEST_KIT_TTL_DAYS * DAY_MS)),
          origin: mine,
        },
      );
    }
    return { workspaceSlug, email, subject: memberSubject, role: isAdmin ? "admin" : "participant", added: true, next: "被加入者首次登录后自动绑定" };
  }

  /**
   * The registry is the ownership/expiry/protection authority. The caller supplies
   * neither identity provenance nor ticket lifetime. The IdP must independently
   * enforce the immutable test-kit user marker and original service principal.
   */
  async reissueLogin(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const enabled = this.requireEnabled();
    const subject = str(args, "subject")!;
    const loginChallenge = str(args, "loginChallenge")!;
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(loginChallenge)) {
      throw new TestKitError("invalid_request", "请先打开 ck 的正常登录页，提供该页的 login_challenge");
    }
    const db = this.systemDb();
    const fixture = await findTestSubject(db, subject);
    const deny = () => new TestKitError("not_eligible", "只能为自己创建、未到期且未受保护的测试账号重新签发登录链接");
    if (!fixture || fixture.origin !== TestKitService.originFor(actor.subject) || fixture.purge_in_progress === true
      || typeof fixture.email !== "string" || isExpired(fixture, this.now())) throw deny();
    const email = fixture.email.trim().toLowerCase();
    const expiry = dateTimeTimestamp(fixture.expires_at);
    if (!Number.isFinite(expiry) || expiry <= this.now().getTime()
      || !enabled.test(email) || email.split("@").pop() !== "qa.maplayer.top"
      || isProtectedFixtureEmail(email, this.protectedEmails)
      || (this.deps.protectedSubjects ?? []).includes(subject)) throw deny();

    const invitation = await this.inviteRow(db, testKitInviteKey(email));
    if (!invitation || !invitation.managed || invitation.status !== "completed" || invitation.purged
      || invitation.adopted || invitation.operator !== actor.subject || invitation.idpUserId !== subject
      || invitation.email.trim().toLowerCase() !== email) throw deny();
    const slugs = new Set((this.deps.protectedSlugs ?? []).map((slug) => slug.trim().toLowerCase()));
    if (slugs.size !== 0) {
      const owned = rows(await db.query("SELECT slug FROM workspace WHERE owner_subject = $subject;", { subject }));
      const memberships = rows(await db.query(
        "SELECT workspace.slug AS slug FROM user_workspace_index WHERE subject = $subject;", { subject },
      ));
      if ([...owned, ...memberships].some((row) => typeof row.slug !== "string" || slugs.has(row.slug.toLowerCase()))) throw deny();
    }
    const verify = this.deps.idpLoginChallengeActive;
    if (!verify) throw new TestKitError("login_link_unavailable", "测试登录签发服务暂不可用");
    const [idpUser, challengeActive, expectedRevision] = await Promise.all([
      this.deps.idpFindUser(email), verify(loginChallenge), fixtureLoginRevision(db, subject),
    ]).catch(() => { throw new TestKitError("login_link_unavailable", "无法确认账号或原登录挑战"); });
    if (idpUser?.id !== subject || idpUser.status !== "active") throw deny();
    if (!challengeActive) throw new TestKitError("invalid_request", "原登录挑战已失效，请在同一浏览器重新打开正常登录页");
    // Re-read after other I/O: a purge or registration change cannot leave us
    // relying on a stale accepted fixture snapshot.
    const latest = await findTestSubject(db, subject);
    if (!latest || latest.origin !== fixture.origin || latest.email !== fixture.email || latest.purge_in_progress === true
      || dateTimeTimestamp(latest.expires_at) !== expiry || expiry <= this.now().getTime()) throw deny();

    const expiresAt = new Date(Math.min(this.now().getTime() + 5 * 60_000, expiry));
    const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
    try {
      await issueFixtureLogin(db, {
        subject, agent: actor.subject, email: fixture.email, expiresAt, expectedRevision,
        tokenHash: stableSha256(token), challengeHash: stableSha256(loginChallenge),
      }, this.loginProtections());
    } catch {
      // No fallback to token extraction, ordinary invite reissue, or another account.
      throw new TestKitError("login_link_unavailable", "签发未确认，请核对授权及登录挑战");
    }
    const url = new URL("https://auth.maplayer.top/login/ck");
    url.searchParams.set("login_challenge", loginChallenge);
    url.hash = new URLSearchParams({ "test-kit-login": token }).toString();
    return { loginUrl: url.toString(), expiresAt: expiresAt.toISOString() };
  }

  private loginProtections() {
    return {
      emails: [...this.protectedEmails],
      subjects: this.deps.protectedSubjects ?? [],
      slugs: (this.deps.protectedSlugs ?? []).map((slug) => slug.trim().toLowerCase()).filter(Boolean),
    };
  }

  /** Bearer redemption only. The original login challenge is part of the proof. */
  async consumeLoginLink(token: string, loginChallenge: string): Promise<{ subject: string; expiresAt: string } | null> {
    if (!this.emailRe || !/^[0-9a-f]{64}$/.test(token) || !/^[A-Za-z0-9_-]{16,256}$/.test(loginChallenge)) return null;
    try {
      const r = await consumeFixtureLogin(this.systemDb(), {
        tokenHash: stableSha256(token), challengeHash: stableSha256(loginChallenge),
      }, this.loginProtections());
      const ms = dateTimeTimestamp(r?.expiresAt);
      return r && ms > this.now().getTime() ? { subject: r.subject, expiresAt: new Date(ms).toISOString() } : null;
    } catch {
      return null;
    }
  }

  async renew(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const subject = str(args, "subject")!;
    const db = this.systemDb();
    const mine = TestKitService.originFor(actor.subject);
    const row = rows(await db.query(
      `SELECT subject, expires_at, origin FROM test_subject WHERE subject = $subject LIMIT 1;`,
      { subject },
    ))[0];
    if (!row) throw new TestKitError("not_found", "该主体不是登记在册的测试账号");
    if (row.origin !== mine) throw new TestKitError("not_owned", "只能续期本 agent 开的测试账号");
    const next = new Date(Math.max(dateTimeTimestamp(row.expires_at), this.now().getTime() + TEST_KIT_TTL_DAYS * DAY_MS));
    // 与手动 purge 互斥（老板终裁 2026-12-11）：手动 purge 开始前打持久
    // purge_in_progress 标记（不自动过期、失败保留、重试幂等）；续期单事务内
    // 条件 UPDATE 见到标记即拒。无租约无代际——标记本身即全部互斥语义。
    let outcome: "ok" | "blocked";
    try {
      outcome = await renewSubjectTransaction(db, subject, next);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TestKitError("db_error", `续期事务失败已回滚：${message}`, true);
    }
    if (outcome === "blocked") {
      throw new TestKitError("purge_in_progress", "该主体正在人工 purge 清理中，续期被拒绝；若非预期请核查主体状态", true);
    }
    return { subject, expiresAt: next.toISOString(), note: `已续期 ${TEST_KIT_TTL_DAYS} 天（含其名下测试 workspace）；到期前可再次续期` };
  }

  async purgeNativeChatTest(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const subject = str(args, "subject")!;
    if (args.confirm !== `purge ${subject}`) {
      throw new TestKitError("confirmation_required", `不可逆：整库删除该账号自己拥有的 workspace。确认请在 confirm 原样填写「purge ${subject}」`);
    }
    const db = this.systemDb();
    const row = await findTestSubject(db, subject);
    if (!row) throw new TestKitError("not_registered", "该主体不是登记在册的测试账号");
    if (row.origin !== NATIVE_CHAT_TEST_ORIGIN) {
      throw new TestKitError("origin_not_allowed", "受控入口只接受 origin=native-chat-test 的测试登记主体");
    }
    const expiresAtMs = dateTimeTimestamp(row.expires_at);
    if (!(expiresAtMs > 0) || expiresAtMs > this.now().getTime()) {
      throw new TestKitError("subject_not_expired", "受控入口只接受已过期的测试登记主体");
    }
    return await this.purge(actor, { ...args, preserveIdpUser: true }, { controlledNativeChatTest: true, forcePreserveIdpUser: true });
  }

  async purge(actor: TestKitActor, args: Record<string, unknown>, internal?: { controlledNativeChatTest?: boolean; forcePreserveIdpUser?: boolean }) {
    this.authorize(actor);
    const subject = str(args, "subject")!;
    if (args.confirm !== `purge ${subject}`) {
      throw new TestKitError("confirmation_required", `不可逆：整库删除该账号自己拥有的 workspace。确认请在 confirm 原样填写「purge ${subject}」`);
    }
    const db = this.systemDb();
    const pending = rows(await db.query(
      `SELECT id, test_kit_cancel_state FROM ops_invitation WHERE idp_user_id = $subject AND operator_subject = $agent
       AND test_kit_managed = true AND status != "completed" AND test_kit_purged_at = NONE LIMIT 1;`,
      { subject, agent: actor.subject },
    ))[0];
    if (pending?.test_kit_cancel_state === "failed") {
      throw new TestKitError("cleanup_failed", "IdP 撤销未完成，自动重试已停止；请调用 test_kit_status 查看原因并联系管理员");
    }
    if (pending) throw new TestKitError("cleanup_pending", "开通仍在处理，失败产物会自动清理；请调用 test_kit_status");
    const row = await findTestSubject(db, subject);
    if (!row) {
      // 已清理过的账号：test_subject 行已删，开通行留着 test_kit_purged_at
      // 标记。重复 purge 返回幂等结果而不是报错，调用方据此判定清理已完成。
      const purged = rows(await db.query(
        `SELECT id, email, status, test_kit_managed, test_kit_cancel_state FROM ops_invitation
         WHERE idp_user_id = $subject AND operator_subject = $agent AND test_kit_purged_at != NONE
         LIMIT 1;`,
        { subject, agent: actor.subject },
      ))[0];
      if (purged) {
        // 幂等返回前补一次尽力禁用（数据早已清净，禁用仅是登录卫生加分项）：
        // 受限禁用路径可用则补上，不可用/失败如实返回 idpDisabled:false，不再报错。
        const preserveRequested = args.preserveIdpUser === true;
        if (preserveRequested) assertPreserveIdpAllowed(typeof purged.email === "string" ? purged.email : null);
        const preservedBefore = await hasPreserveIdpAudit(db, subject);
        const preserveIdp = preserveRequested || preservedBefore;
        const deps = await this.deps.reaperDeps();
        // 旧回执只授权原 agent 补扫同来源残库；遇阻时不禁用 IdP、不改任何成员或标记。
        const residual = rows(await db.query(
          `SELECT VALUE id FROM workspace WHERE owner_subject=$subject AND test_origin=$origin LIMIT 65;`,
          { subject, origin: TestKitService.originFor(actor.subject) },
        )).map(String);
        const holds=await preflightLegacyPurgeWorkspaces(deps,residual);
        if(holds.length) return {subject,alreadyPurged:true,workspacesPurged:0,workspacesSkipped:holds.length,
          skipReason:holds[0],idpDisabled:false,userRowsScrubbed:0};
        let workspacesPurged=0;
        for(const ref of residual){
          const outcome=await purgeTestWorkspace(deps,ref);
          if(outcome!=="purged") return {subject,alreadyPurged:true,workspacesPurged,workspacesSkipped:1,
            skipReason:outcome==="transient"?"transient":"workspace_changed",idpDisabled:false,userRowsScrubbed:0};
          workspacesPurged++;
        }
        const workspacesSkipped=0;
        const idpDisabled=preserveIdp?false:purged.status==="failed"&&purged.test_kit_managed===true
          ? purged.test_kit_cancel_state==="disabled" : await bestEffortDisableIdpUser(deps,subject);
        const email=typeof purged.email==="string"&&purged.email.length>0 ? purged.email.toLowerCase():null;
        const dbNames=rows(await db.query(`SELECT VALUE db_name FROM workspace;`)).map(String).filter(Boolean);
        const userRowsScrubbed=await scrubWorkspaceUserRows(deps,dbNames,subject,email);
        const idpStatus = preserveIdp ? await this.idpStatusFor(email, subject) : null;
        return { subject, alreadyPurged: true, workspacesPurged, workspacesSkipped, idpDisabled, userRowsScrubbed, ...(preserveIdp ? { idpPreserved: true, idpStatus } : {}) };
      }
      throw new TestKitError("not_owned", "只能清理本 agent 经 test_kit_provision 开通的测试账号");
    }
    if (internal?.controlledNativeChatTest !== true && row.origin !== TestKitService.originFor(actor.subject)) {
      throw new TestKitError("not_owned", "只能清理本 agent 经 test_kit_provision 开通的测试账号");
    }
    const force = args.force === true;
    if (!force && isProtectedFixtureEmail(row.email, this.protectedEmails)) {
      throw new TestKitError("protected_fixture", "该主体属于受保护夹具；如确需销毁，必须在 confirm 之外显式传 force=true");
    }
    const preserveRequested = internal?.forcePreserveIdpUser === true || args.preserveIdpUser === true;
    const preserveDomain = preserveRequested ? assertPreserveIdpAllowed(row.email) : null;
    const preserveIdpUser = preserveRequested || await hasPreserveIdpAudit(db, subject);
    if (preserveIdpUser) await assertNoPaymentEvidence(db, subject);
    const deps = {
      ...await this.deps.reaperDeps(),
      protectedEmails: [...this.protectedEmails],
      allowProtectedPurge: force,
    };
    try {
      const result=await purgeTestSubject(deps,subject,{
        skipIdpDisable:preserveIdpUser,
        ...(preserveRequested&&preserveDomain ? {preserveAudit:{actor:actor.subject,domain:preserveDomain}} : {}),
      });
      if(result.skipReason==="transient") throw new TestKitError(
        "purge_incomplete_transient","存在开通中的工作区；未改标记、登记或工作区，待开通完成后重试",true);
      const idpStatus=preserveIdpUser&&!result.skipReason ? await this.idpStatusFor(row.email,subject) : null;
      return {subject,...result,...(force&&!result.skipReason?{protectedForced:true}:{}),
        ...(preserveIdpUser?{idpPreserved:true,idpStatus}:{})};
    } catch(error) {
      if(error instanceof PurgeIncompleteTransientError) throw new TestKitError(
        "purge_incomplete_transient","清理中发现暂态工作区，保留登记与清单，未写完成回执；待开通完成后重试",true);
      throw error;
    }
  }

  private async idpStatusFor(email: string | null, subject: string): Promise<string | null> {
    if (!email) return null;
    try {
      const user = await this.deps.idpFindUser(email);
      return user?.id === subject ? user.status ?? null : null;
    } catch {
      return null;
    }
  }

  private authorize(actor: TestKitActor): void {
    if (!actor.capabilities.includes("test.provision")) {
      throw new TestKitError("forbidden", "需要 test.provision 能力（授权连接器时勾选 test.provision scope）");
    }
  }

  private requireEnabled(): RegExp {
    if (!this.emailRe) throw new TestKitError("disabled", "测试物料自助未启用（TEST_KIT_EMAIL_PATTERN 未配置）");
    return this.emailRe;
  }

  private own(actor: TestKitActor, row: InviteRow): InviteRow {
    if (row.operator !== actor.subject) throw new TestKitError("not_owned", "该邮箱已被其他 agent 用于开通测试账号；换一个新别名");
    return row;
  }

  private stale(row: InviteRow): boolean {
    return !row.managed && row.status === "processing" && this.now().getTime() - row.createdAtMs > TEST_KIT_STALE_MS;
  }

  private async inviteRow(db: Queryable, key: string): Promise<InviteRow | null> {
    const row = rows(await db.query(`SELECT ${INVITE_ROW_FIELDS} FROM ops_invitation WHERE idempotency_key = $key LIMIT 1;`, { key }))[0];
    return row ? toInviteRow(row) : null;
  }

  private async myInviteRows(db: Queryable, actor: TestKitActor, where: string): Promise<InviteRow[]> {
    return rows(await db.query(
      `SELECT ${INVITE_ROW_FIELDS} FROM ops_invitation
       WHERE operator_subject = $agent AND string::starts_with(idempotency_key, $prefix) AND test_kit_purged_at = NONE AND ${where};`,
      { agent: actor.subject, prefix: TEST_KIT_KEY_PREFIX },
    )).map(toInviteRow);
  }

  /** 已有开通行的现状：已清理 → 拒绝；中断 → 收养；其余按 InviteService 记录结算并补收链接。 */
  private async report(actor: TestKitActor, db: Queryable, row: InviteRow, cleanup = true) {
    if (!row.purged && row.status === "failed" && row.errorCode === INVITE_PROVISIONING_CONFLICT) {
      throw new TestKitError(INVITE_PROVISIONING_CONFLICT, "工作区开通暂未完成，请使用原请求重试", true);
    }
    if (!row.purged && row.status === "failed" && row.errorCode === INVITE_PROVISIONING_REPAIR) {
      throw new TestKitError(INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE);
    }
    if (row.status === "failed" && row.managed) return this.reportManagedFailure(row, cleanup);
    if (row.purged) throw new TestKitError("purged", "该邮箱的测试账号已清理，不能复用；换一个新别名");
    if (row.managed && row.status === "processing") return this.processing(row.email);
    if (row.adopted || this.stale(row)) return this.adopt(actor, db, row);
    const result = await this.deps.invites.get(row.key);
    if (!result) throw new TestKitError("not_found", "开通记录不存在");
    return this.settleAndCollect(actor, db, row, result, null);
  }

  private async settleAndCollect(actor: TestKitActor, db: Queryable, row: InviteRow, result: InviteResult, activationUrl: string | null) {
    try {
      const settled = await this.settle(actor, db, row, result, activationUrl);
      if (settled.status !== "completed" || settled.activationUrl) return settled;
      const collected = await this.deps.invites.collect(row.key, { testKit: true });
      return { ...settled, activationUrl: collected?.activationUrl ?? null };
    } catch (error) {
      if (isAtomicConflict(error)) return this.processing(row.email);
      if (result.status === "completed" && result.delivery?.pendingCollect && error instanceof TestKitError) {
        const collected = await this.deps.invites.collect(row.key, { testKit: true });
        if (collected?.activationUrl) return this.fallback(result, collected.activationUrl);
      }
      throw error;
    }
  }

  private processing(email: string) {
    return { email, status: "processing", activationUrl: null, next: "开通结果处理中：稍后用同一 email 调 test_kit_status" };
  }

  private async reportManagedFailure(row: InviteRow, cleanup = true) {
    if (row.cancelState === "failed") return this.reportCancelFailure(row);
    if (!row.purged && cleanup) {
      await this.deps.reaperDeps().then((deps) => purgeFailedTestKitInvitation(deps, row.key)).catch(() => false);
      row = await this.inviteRow(this.systemDb(), row.key) ?? row;
    }
    if (row.cancelState === "failed") return this.reportCancelFailure(row);
    if (!row.purged && row.errorCode === INVITE_PROVISIONING_REPAIR) {
      throw new TestKitError(INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE);
    }
    if (!row.purged && row.recoveryBlocked) return {
      email: row.email, status: "cleanup_failed", activationUrl: null, cleanupError: row.recoveryBlocked,
      next: "无法安全清理部分开通产物；请联系管理员",
    };
    if (!row.purged && cleanup && !row.resumed) {
      return { ...this.processing(row.email), next: "正在自动清理开通产物：稍后用同一 email 调 test_kit_status" };
    }
    if (!row.purged) return {
      email: row.email, status: "failed", activationUrl: null, cleanupStatus: "pending",
      next: "开通失败，正在自动清理；请稍后查看清理结果，清理完成后可用新邮箱重试",
    };
    if (row.cancelState === "disabled") return {
      email: row.email, status: "failed", activationUrl: null, cleanupStatus: "idp_disabled",
      next: "测试工作区和权限已清理；IdP 账号已禁用、未撤销，请换一个新别名重试",
    };
    return { email: row.email, status: "failed", activationUrl: null, next: "开通失败，测试工作区和权限已自动清理；请换一个新别名重试" };
  }

  private reportCancelFailure(row: InviteRow) {
    return {
      email: row.email, status: "cleanup_failed", activationUrl: null, cleanupError: row.cancelError,
      next: "IdP 撤销未完成，自动重试已停止；请联系管理员",
    };
  }

  private fallback(result: InviteResult, activationUrl: string | null) {
    if (!activationUrl) throw new TestKitError("internal", "开通结果暂不可读，稍后用该 email 调 test_kit_status");
    return {
      email: result.user?.email ?? "", status: result.status as string, subject: result.user?.id ?? null,
      workspace: result.workspace?.slug ?? null, activationUrl, registered: false,
      warning: "测试主体登记未完成；稍后调 test_kit_list 会自动补登记",
    };
  }

  /** 试用就绪主体：确保个人计费账户存在并授予试用资格（与 paddle-checkout 同形，幂等）。 */
  private async ensureTrialEligibility(db: Queryable, userId: string, email: string) {
    await db.query(`
      BEGIN;
      LET $account = (INSERT INTO billing_account {
        account_key: "personal:" + $subject, name: $email, kind: "personal", status: "active",
      } ON DUPLICATE KEY UPDATE account_key = account_key RETURN AFTER)[0];
      INSERT INTO billing_account_member {
        billing_account: $account.id, subject: $subject, role: "owner", status: "active",
      } ON DUPLICATE KEY UPDATE role = role RETURN NONE;
      COMMIT;
    `, { subject: userId, email });
    await setTrialEligibility(db, {
      accountKey: `personal:${userId}`, enabled: true,
      reason: "test-kit 试用就绪主体", subject: "test-kit",
    });
  }

  /** 把一次开通结果落成测试主体登记；任何结算错误都不吞掉已到手的一次性激活链接。 */
  private async settle(actor: TestKitActor, db: Queryable, row: InviteRow, result: InviteResult, activationUrl: string | null) {
    try {
      const settled = await this.settleInner(actor, db, row, result, activationUrl);
      if (row.trialReady && settled.status === "completed" && result.user?.id) {
        await this.ensureTrialEligibility(db, result.user.id, row.email);
      }
      return settled;
    } catch (error) {
      if (!activationUrl) throw error;
      return this.fallback(result, activationUrl);
    }
  }

  private async settleInner(actor: TestKitActor, db: Queryable, row: InviteRow, result: InviteResult, activationUrl: string | null) {
    if (row.managed && result.status === "failed") return this.reportManagedFailure(row);
    const base = { email: row.email, status: result.status as string };
    if (result.status === "processing") {
      if (row.managed) return this.processing(row.email);
      if (this.stale(row)) return this.adopt(actor, db, row);
      return { ...base, activationUrl: null, next: "开通进行中：稍后用同一 email 调 test_kit_status" };
    }
    if (row.adopted || result.status === "failed" || !result.user) return this.adopt(actor, db, row);
    // 行已由 own() 确认归本 agent；只登记本行建出的用户（新建，或行上记下的新建用户 id）。
    const ours = result.user.outcome === "created" || row.idpUserId === result.user.id;
    if (!ours) throw new TestKitError("email_in_use", "该邮箱在身份系统已有账号，未登记为测试账号；请换一个未用过的邮箱");
    const expiresAt = this.expiry(row);
    await this.register(actor, db, result.user.id, row.email, expiresAt);
    // 仅返回本次邀请的耗时和路径，测量失败不影响一次性链接交付。
    const metrics: { provisioningMs?: number; fromReserve?: boolean } = {};
    if (result.workspace && row.createdAtMs > 0 && row.completedAtMs >= row.createdAtMs) {
      metrics.provisioningMs = row.completedAtMs - row.createdAtMs;
      const marker = await db.query(
        "SELECT provisioning_database_marker FROM workspace WHERE slug = $slug AND owner_subject = $owner AND status = 'active' LIMIT 1;",
        { slug: result.workspace.slug, owner: result.user.id },
      ).then(data => rows(data)[0]?.provisioning_database_marker).catch(() => undefined);
      if (typeof marker === "string") metrics.fromReserve = marker.startsWith("reserve-");
    }
    return {
      ...base,
      ...metrics,
      ...(row.resumed ? { resumed: true } : {}),
      subject: result.user.id,
      workspace: result.workspace?.slug ?? null,
      expiresAt: expiresAt.toISOString(),
      activationUrl,
      next: activationUrl
        ? "在浏览器打开 activationUrl 设置密码（链接一次性，24 小时内有效）"
        : "激活链接已下发过（只能收取一次）",
    };
  }

  /** 失败或中断的行：登记本行建出的用户交给 reaper 清理（没建出用户则无产物），邮箱作废。 */
  private async adopt(actor: TestKitActor, db: Queryable, row: InviteRow) {
    if (!row.adopted) {
      await db.query(`UPDATE ops_invitation SET test_kit_adopted_at = time::now() WHERE idempotency_key = $key AND test_kit_adopted_at = NONE;`, { key: row.key });
    }
    // 收养后后台执行仍可能完成并建出 workspace：每次都重新登记（幂等）并补标记它的 workspace。
    if (row.idpUserId) await this.register(actor, db, row.idpUserId, row.email, this.expiry(row));
    return {
      email: row.email,
      status: "failed",
      activationUrl: null,
      next: "开通失败或中断，该邮箱作废（已建出的账号会到期自动清理）；换一个新别名重试",
    };
  }

  private expiry(row: InviteRow): Date {
    // 到期锚定开通行创建时刻：补登记、收养都不延长寿命；已过期的直接交给下一轮 reaper。
    // 旧开通没有 ttl_hours，保留已承诺的 30 天。重复调用、收养和重启均使用第一次落盘的时长。
    return new Date((row.createdAtMs || this.now().getTime()) + (row.ttlHours ?? LEGACY_TTL_DAYS * 24) * DAY_MS / 24);
  }

  /** 本 agent 的开通行里，已结束（或中断）、未清理、尚未登记的：补登记。 */
  private async reconcile(actor: TestKitActor, db: Queryable): Promise<void> {
    const candidates = await this.myInviteRows(db, actor, `created_at > time::now() - 32d`);
    const known = new Set(rows(await db.query(
      `SELECT VALUE string::lowercase(email) FROM test_subject WHERE origin = $origin AND email != NONE;`,
      { origin: TestKitService.originFor(actor.subject) },
    )).map(String));
    for (const row of candidates) {
      // 已登记的正常行跳过；收养过的行每次都过一遍，以标记后台执行迟到建出的 workspace。
      if (row.managed && row.status !== "completed") continue;
      if (known.has(row.email.toLowerCase()) && !row.adopted) continue;
      if (row.status === "processing" && !this.stale(row)) continue;
      await (async () => {
        if (row.adopted || this.stale(row)) return this.adopt(actor, db, row);
        const result = await this.deps.invites.get(row.key);
        if (result) await this.settleInner(actor, db, row, result, null);
      })().catch(() => undefined);
    }
  }

  private async activeCount(db: Queryable, actor: TestKitActor): Promise<number> {
    const list = rows(await db.query(
      `SELECT expires_at FROM test_subject WHERE origin = $origin;`,
      { origin: TestKitService.originFor(actor.subject) },
    ));
    const now = this.now();
    const processing = await this.pendingRows(db, actor);
    return list.filter((row) => !isExpired({ expires_at: row.expires_at as string }, now)).length + processing.length;
  }

  private async pendingRows(db: Queryable, actor: TestKitActor): Promise<InviteRow[]> {
    const rows = await this.myInviteRows(db, actor, `(status = "processing" OR (status = "failed" AND test_kit_managed = true))`);
    return rows.filter((row) => row.managed || (!row.adopted && !this.stale(row)));
  }

  private async register(actor: TestKitActor, db: Queryable, subject: string, email: string, expiresAt: Date): Promise<void> {
    const origin = TestKitService.originFor(actor.subject);
    const existing = await findTestSubject(db, subject);
    if (existing?.purge_in_progress) throw new TestKitError("purge_in_progress", "清理进行中，不补登记", true);
    if (existing && existing.origin !== origin) throw new TestKitError("not_owned", "该账号已由他处登记为测试主体");
    const preflight = await computeTestSubjectPreflight(db, subject);
    if (!existing) {
      if (preflight.blockers.length > 0) {
        throw new TestKitError(`conflict-${preflight.blockers[0]!.code}`, preflight.blockers[0]!.message);
      }
      await db.query(
        `INSERT INTO test_subject { subject: $subject, email: $email, expires_at: $expiresAt, origin: $origin }
         ON DUPLICATE KEY UPDATE updated_at = time::now();`,
        { subject, email, expiresAt: new DateTime(expiresAt), origin },
      );
    }
    // 已登记也要补标记：收养后后台执行迟到建出的 workspace 必须进入到期清理。
    const until = existing ? new Date(dateTimeTimestamp(existing.expires_at)) : expiresAt;
    for (const workspace of preflight.workspaces) {
      if (!workspace.wouldBeMarked) continue;
      // 已登记主体的补标记只针对它自己拥有、尚未标记的 workspace（收养后迟到建出的库），不改动别人的测试 workspace。
      if (existing && (!workspace.isOwner || workspace.testExpiresAt !== null)) continue;
      await db.query(
        `UPDATE $wid SET test_expires_at = $expiresAt, test_origin = $origin;`,
        { wid: new StringRecordId(workspace.id), expiresAt: new DateTime(until), origin },
      );
    }
  }
}
