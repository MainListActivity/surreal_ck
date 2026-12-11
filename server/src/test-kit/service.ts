// 测试物料自助（运营 MCP test_kit_* 工具的服务层）。
//
// 持 test.provision 的 agent 只能在「自己开的测试账号」范围内操作：
//   - provision：经代办开通（InviteService）新建 IdP 用户 + trial workspace + 小额 AI 额度，
//     登记为 test_subject（origin = test-kit:<agent>），一次性返回激活链接（密码由激活页设置）。
//   - status：查询开通进度，完成后一次性收取激活链接。
//   - list / add_member / purge：只作用于本 agent 开的账号。
//
// 生命周期（刻意不做续跑）：
//   - 账号身份 = 邮箱。代办开通的幂等键只由邮箱派生，任何 agent 并发用同一邮箱都收敛到同一行；
//     行归先占到的 agent，其他 agent 一律 not_owned。开通前确认产品与 IdP 都没有这个邮箱。
//   - 只登记「本行建出的用户」：完成时 outcome=created，或 InviteService 在新建用户后立即落到行上的
//     idp_user_id。绝不按邮箱回查 IdP 认领用户。
//   - 明确执行失败的测试开通由 reaper 自动清理；中断行不续跑，继续沿用「收养」：
//     有 idp_user_id 就把该用户登记为测试主体（到期锚定行 created_at + 30 天），交给 reaper 清掉
//     它留下的 workspace 等产物；邮箱作废。没有 idp_user_id 说明还没建出用户，无产物可清。
//   - 清理（手动或到期 reaper）给开通行打 test_kit_purged_at，对账不再登记回来。

import { DateTime, StringRecordId } from "surrealdb";
import { createOpsInvitationSchema, type CreateOpsInvitation } from "@surreal-ck/shared";
import type { InviteResult, InviteService } from "../invitations/invite-service";
import { TEST_KIT_KEY_PREFIX, TEST_KIT_STALE_MS, testKitInviteKey } from "./provision-state";
import { InviteError } from "../invitations/invite-service";
import type { MemberManager } from "../workspaces/member-manager";
import { findTestSubject, isExpired, type Queryable } from "../test-subjects/store";
import { setTrialEligibility } from "../workspaces/pro-trial-store";
import { renewSubjectTransaction } from "./renewal-transaction";
import { computeTestSubjectPreflight, lookupSubjectsByEmail } from "../test-subjects/preflight";
import { purgeFailedTestKitInvitation, purgeTestSubject, purgeTestWorkspace, type TestSubjectReaperDeps } from "../test-subjects/reaper";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { dateTimeTimestamp } from "../db/surreal-values";
import { DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION } from "../env";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE } from "../workspaces/provisioning-conflict";

export class TestKitError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
    this.name = "TestKitError";
  }
}


/** purge 链的禁用闸：缺依赖/IdP 拒绝/超时一律转为带明确错误码的可重试错误，不静默前进。 */
async function disableOrThrow(deps: { disableIdpUser?: (userId: string) => Promise<void> }, subject: string): Promise<void> {
  if (!deps.disableIdpUser) {
    throw new TestKitError("idp_disable_unconfigured", "test-kit 主体 purge 需要 IdP 禁用器（IdP 管理端未配置）", true);
  }
  try {
    await deps.disableIdpUser(subject);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new TestKitError("idp_disable_failed", `IdP 禁用失败，purge 未前进（重试安全）：${message}`, true);
  }
}

export type TestKitActor = Readonly<{ subject: string; kind?: string; capabilities: readonly string[] }>;

export const TEST_KIT_TTL_DAYS = 30;
export const TEST_KIT_AI_AMOUNT = 100;
const DAY_MS = 86_400_000;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export type TestKitDeps = Readonly<{
  invites: Pick<InviteService, "provision" | "get" | "collect">;
  members: Pick<MemberManager, "addMember">;
  getSystemDb: () => Promise<Queryable>;
  /** 身份系统按邮箱查用户（仅用于开通前查重）；查不到返回 null，不可用时抛错。 */
  idpFindUser: (email: string) => Promise<{ id: string } | null>;
  reaperDeps: () => Promise<TestSubjectReaperDeps>;
  /** 整串匹配、忽略大小写；未配置 = 自助开通关闭。 */
  emailPattern?: string;
  maxActive?: number;
  quotaPlanRevisionId?: string;
  now?: () => Date;
}>;

type InviteRow = {
  key: string;
  operator: string;
  email: string;
  status: string;
  errorCode: string | null;
  createdAtMs: number;
  executionUntilMs: number;
  /** InviteService 新建 IdP 用户后立即落下的用户 id（= 本行建出的用户）。 */
  idpUserId: string | null;
  purged: boolean;
  managed: boolean;
  /** 试用就绪开通（无工作区）：完成后须确保个人计费账户 + 试用资格。 */
  trialReady: boolean;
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

function str(args: Record<string, unknown>, name: string, required = true): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new TestKitError("invalid_request", `${name} 必填`);
    return undefined;
  }
  if (typeof value !== "string") throw new TestKitError("invalid_request", `${name} 必须是字符串`);
  return value.trim();
}

const INVITE_ROW_FIELDS = "idempotency_key, operator_subject, email, status, error_code, created_at, execution_until, idp_user_id, test_kit_purged_at, test_kit_adopted_at, test_kit_managed, trial_ready";

function toInviteRow(row: Record<string, unknown>): InviteRow {
  return {
    key: String(row.idempotency_key),
    operator: String(row.operator_subject),
    email: String(row.email),
    status: String(row.status),
    errorCode: typeof row.error_code === "string" ? row.error_code : null,
    createdAtMs: dateTimeTimestamp(row.created_at),
    executionUntilMs: dateTimeTimestamp(row.execution_until),
    idpUserId: typeof row.idp_user_id === "string" && row.idp_user_id.length > 0 ? row.idp_user_id : null,
    purged: dateTimeTimestamp(row.test_kit_purged_at) > 0,
    managed: row.test_kit_managed === true,
    trialReady: row.trial_ready === true,
    adopted: dateTimeTimestamp(row.test_kit_adopted_at) > 0,
  };
}

/** 轮次心跳停滞阈值：删除单库是秒级操作，120s 无心跳即视为执行进程已死（停滞轮次）。
 * 活进程每个删除步骤都推进心跳，不会被误判。 */
export const PURGE_ROUND_STALE_MS = 120_000;

export class TestKitService {
  private readonly now: () => Date;
  private readonly maxActive: number;
  private readonly emailRe: RegExp | null;

  constructor(private readonly deps: TestKitDeps) {
    this.now = deps.now ?? (() => new Date());
    this.maxActive = deps.maxActive ?? 10;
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
      plan: "trial",
      aiAllowance: TEST_KIT_AI_AMOUNT,
      origin: TestKitService.originFor(actor.subject),
      note: "每个测试账号用一个新别名；若开通返回可重试的事务冲突，请用原请求重试。",
    };
  }

  async provision(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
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
        expiresAt: new Date((existing?.createdAtMs || this.now().getTime()) + (TEST_KIT_TTL_DAYS + 1) * DAY_MS).toISOString(),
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
      result = await this.deps.invites.provision({ subject: actor.subject, capabilities: ["subscription.manage"] }, input, { testKit: true });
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
    return this.report(actor, db, this.own(actor, row));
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
      .map((row) => ({ email: row.email, status: "processing", next: "稍后用该 email 调 test_kit_status" }));
    return { maxActive: this.maxActive, subjects: out, inFlight };
  }

  async addMember(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const workspaceSlug = str(args, "workspaceSlug")!;
    const email = str(args, "email")!.toLowerCase();
    const isAdmin = args.isAdmin === true;
    const mine = TestKitService.originFor(actor.subject);
    const db = await this.deps.getSystemDb();
    const now = this.now();
    const ws = rows(await db.query(
      `SELECT owner_subject, test_expires_at FROM workspace WHERE slug = $slug LIMIT 1;`,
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
    if (!member) throw new TestKitError("not_test_subject", "被加入的邮箱必须是本 agent 开的未到期测试账号（先用 test_kit_provision 开通）");
    const result = await this.deps.members.addMember({
      callerSubject: String(ws.owner_subject),
      slug: workspaceSlug,
      email,
      displayName: str(args, "displayName", false),
      isAdmin,
    });
    if (result.kind === "workspace-not-found") throw new TestKitError("not_found", "workspace 不存在");
    if (result.kind === "forbidden") throw new TestKitError("forbidden", "workspace 所有者已不是管理员，无法代加成员");
    if (result.kind === "seat-limit-reached") {
      throw new TestKitError("member-seat-limit-reached", `当前有 ${result.memberCount} 位成员，付费席位上限为 ${result.seatLimit}。`);
    }
    return { workspaceSlug, email, role: isAdmin ? "admin" : "participant", added: true, next: "被加入者首次登录后自动绑定" };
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
    const next = new Date(this.now().getTime() + TEST_KIT_TTL_DAYS * DAY_MS);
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

  async purge(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const subject = str(args, "subject")!;
    if (args.confirm !== `purge ${subject}`) {
      throw new TestKitError("confirmation_required", `不可逆：整库删除该账号自己拥有的 workspace。确认请在 confirm 原样填写「purge ${subject}」`);
    }
    const db = this.systemDb();
    const pending = rows(await db.query(
      `SELECT id FROM ops_invitation WHERE idp_user_id = $subject AND operator_subject = $agent
       AND test_kit_managed = true AND status != "completed" AND test_kit_purged_at = NONE LIMIT 1;`,
      { subject, agent: actor.subject },
    ))[0];
    if (pending) throw new TestKitError("cleanup_pending", "开通仍在处理，失败产物会自动清理；请调用 test_kit_status");
    const row = await findTestSubject(db, subject);
    if (!row) {
      // 已清理过的账号：test_subject 行已删，开通行留着 test_kit_purged_at
      // 标记。重复 purge 返回幂等结果而不是报错，调用方据此判定清理已完成。
      const purged = rows(await db.query(
        `SELECT id FROM ops_invitation
         WHERE idp_user_id = $subject AND operator_subject = $agent AND test_kit_purged_at != NONE
         LIMIT 1;`,
        { subject, agent: actor.subject },
      ))[0];
      if (purged) {
        // 历史半态回填：早期 purge 不禁用 IdP（或禁用失败中断），主体可能仍可登录。
        // 幂等返回前先补禁用——失败则整体报错（retryable），不放任「已清理」名义下仍可登录的主体。
        const deps = await this.deps.reaperDeps();
        await disableOrThrow(deps, subject);
        return { subject, alreadyPurged: true, workspacesPurged: 0, workspacesSkipped: 0 };
      }
      throw new TestKitError("not_owned", "只能清理本 agent 经 test_kit_provision 开通的测试账号");
    }
    if (row.origin !== TestKitService.originFor(actor.subject)) {
      throw new TestKitError("not_owned", "只能清理本 agent 经 test_kit_provision 开通的测试账号");
    }
    const deps = await this.deps.reaperDeps();
    // 数据库轮次认领（dot 复核 2026-12-11）：标记、轮次、快照在一个事务里原子落地——
    // 认领条件 purge_round = NONE 或心跳已停滞：同一主体同时只有一个活跃轮次，
    // 重叠清理在认领处即拒（不可能出现「先结束的清掉另一次的标记」）。
    // 快照只在首次打标写入（purge_in_progress != true 守卫）：重试不得用后补的残缺
    // 快照覆盖首份，否则中止判定会把「已删一半」误认为「未开始」。
    const round = crypto.randomUUID();
    const staleBefore = new Date(this.now().getTime() - PURGE_ROUND_STALE_MS);
    try {
      await db.query(
        `BEGIN TRANSACTION;
         LET $claim = (UPDATE test_subject SET purge_round = $round, purge_round_heartbeat = time::now()
           WHERE subject = $subject AND (purge_round = NONE OR purge_round_heartbeat < $stale));
         IF array::len($claim) = 0 THEN THROW "purge_round_active" END;
         UPDATE test_subject SET purge_in_progress = true,
           purge_workspace_snapshot = (SELECT VALUE db_name FROM workspace WHERE owner_subject = $subject)
         WHERE subject = $subject AND purge_in_progress != true;
         COMMIT TRANSACTION;`,
        { subject, round, stale: staleBefore },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("purge_round_active")) {
        throw new TestKitError("purge_round_active", "该主体的清理正在另一轮次执行中；执行停止后（心跳停滞）重试即为继续清理", true);
      }
      throw error;
    }
    try {
      // 轮换语义的安全顺序（dot 复核阻断项，2026-12-10 生产实证）：先确认 IdP 禁用成功，
      // 再打清理标记、再删任何资源。禁用失败/超时/不可达时整体不前进——数据还在、账号也没被
      // 误判为已清理，授权修复后重试即可。禁用幂等：重复 PATCH disabled 在 IdP 侧是 no-op，
      // purgeTestSubject 的二次调用无追加影响。
      await disableOrThrow(deps, subject);
      // 先打清理标记（purgeTestSubject 末尾也会打）：中途失败也不会被对账登记回来。
      if (row.email) {
        await db.query(
          `UPDATE ops_invitation SET test_kit_purged_at = time::now() WHERE idempotency_key = $key
           AND (test_kit_managed = NONE OR test_kit_managed = false OR status = "completed");`,
          { key: testKitInviteKey(row.email) },
        );
      }
      // 只删该账号自己拥有的 workspace；它被加入的别人的测试 workspace 只摘成员索引（purgeTestSubject）。
      const workspaces = rows(await db.query(`SELECT VALUE id FROM workspace WHERE owner_subject = $subject;`, { subject }));
      let workspacesPurged = 0;
      let workspacesSkipped = 0;
      for (const ref of workspaces) {
        if ((await purgeTestWorkspace(deps, String(ref))) === "purged") workspacesPurged += 1;
        else workspacesSkipped += 1;
        // 心跳随删除步骤推进：停滞判定只看心跳，活进程不会被中止误判。
        await db.query(
          `UPDATE test_subject SET purge_round_heartbeat = time::now() WHERE subject = $subject AND purge_round = $round;`,
          { subject, round },
        );
      }
      await purgeTestSubject(deps, subject);
      // 主体行删除即轮次终结——purge_round/purge_in_progress 随行消亡。
      return { subject, workspacesPurged, workspacesSkipped };
    } catch (error) {
      // 失败轮次不停留「活跃」：立即停滞化心跳，后续重试/中止不必等 120s。
      // 不清标、不清快照——失败保留可重试（老板终裁）。
      await db.query(
        `UPDATE test_subject SET purge_round_heartbeat = time::now() - 1h WHERE subject = $subject AND purge_round = $round;`,
        { subject, round },
      ).catch(() => {});
      throw error;
    }
  }

  /**
   * 中止清理（dot 复核 2026-12-11）：「清理中」标记卡住时的两个明确动作之一——
   * 另一个是继续清理（test_kit_purge 重试，幂等）。中止不是无条件清标：
   * 必须用打标瞬间的库快照对照当前 workspace 行与物理库目录（INFO FOR NS），
   * 确认删除尚未开始（全部行在、全部库在）才允许清标；任一缺失即进度不可逆/不确定，
   * 禁止清标，只能继续清理到底。
   */
  async abortPurge(actor: TestKitActor, args: Record<string, unknown>) {
    this.authorize(actor);
    const subject = str(args, "subject")!;
    const db = this.systemDb();
    const row = await findTestSubject(db, subject);
    if (!row) throw new TestKitError("not_found", "该主体不是登记在册的测试账号（已 purge 完成的无需中止）");
    if (row.origin !== TestKitService.originFor(actor.subject)) {
      throw new TestKitError("not_owned", "只能中止本 agent 开的测试账号的清理");
    }
    const marked = rows(await db.query(
      `SELECT purge_in_progress, purge_workspace_snapshot, purge_round, purge_round_heartbeat FROM test_subject WHERE subject = $subject LIMIT 1;`,
      { subject },
    ))[0];
    if (marked?.purge_in_progress !== true) {
      return { subject, aborted: false, note: "该主体不在清理中，无需中止" };
    }
    // dot 复核：只允许对已停止的失败轮次原子中止。判定依据是数据库轮次心跳——
    // 活进程每个删除步骤推进心跳，心跳新鲜即轮次仍在执行，直接拒绝；
    // 心跳停滞（进程已死/失败轮次已停滞化）才可进入后续进度核查与原子清标。
    const round = typeof marked.purge_round === "string" ? marked.purge_round : null;
    const heartbeat = marked.purge_round_heartbeat ? new Date(String(marked.purge_round_heartbeat)).getTime() : 0;
    if (round !== null && heartbeat > this.now().getTime() - PURGE_ROUND_STALE_MS) {
      throw new TestKitError("abort_in_progress", "该主体的清理轮次仍在执行中（心跳新鲜），不能中止；轮次停止后才可中止", true);
    }
    const snapshot = Array.isArray(marked.purge_workspace_snapshot)
      ? marked.purge_workspace_snapshot.map((entry) => String(entry))
      : null;
    if (!snapshot) {
      // 没有快照 = 打标发生在快照机制上线前或写入不完整——正是「进度不确定」，
      // dot 约束下禁止直接清标。
      throw new TestKitError("abort_unsafe",
        "无删库快照，无法确定清理进度，禁止直接清标；请用 test_kit_purge 继续清理（幂等）", true);
    }
    const presentRows = rows(await db.query(
      `SELECT db_name, status FROM workspace WHERE owner_subject = $subject;`,
      { subject },
    ));
    const presentByDb = new Map(presentRows.map((entry) => [String(entry.db_name), String(entry.status ?? "")]));
    const missingRows = snapshot.filter((dbName) => !presentByDb.has(dbName));
    // 物理库目录：INFO FOR NS 是真实 catalog，不靠行状态推断。
    const catalogRaw = await db.query(`INFO FOR NS;`);
    const catalog = (Array.isArray(catalogRaw) ? catalogRaw[0] : null) as { databases?: Record<string, unknown> } | null;
    if (!catalog?.databases || typeof catalog.databases !== "object") {
      throw new TestKitError("abort_unsafe", "物理库目录不可用，无法确定清理进度，禁止清标", true);
    }
    const existingDbs = new Set(Object.keys(catalog.databases));
    // 行在但库不在：除非行仍处于开通中（库本来就还没建），否则是已发生的不可逆删除。
    const missingDbs = snapshot.filter((dbName) => {
      if (existingDbs.has(dbName)) return false;
      const status = presentByDb.get(dbName);
      return status !== "provisioning" && status !== "provisioning_error";
    });
    if (missingRows.length > 0 || missingDbs.length > 0) {
      throw new TestKitError("abort_unsafe",
        `清理已进入不可逆阶段（${missingRows.length} 个库行已删、${missingDbs.length} 个物理库已删），禁止清标；`
        + "请用 test_kit_purge 继续清理到底（幂等）", true);
    }
    // 零进度确认后的原子清标（dot 复核）：单条 UPDATE 携带轮次条件——
    // 若此刻另一轮次已接管（round 变了）或心跳被推进（轮次复活），条件不匹配零写入，
    // 绝不出现「中止清掉运行中轮次的标记」。轮次为 NONE（认领前崩溃的残态）时以 NONE 匹配。
    // NONE 不参与等值比较（SurrealQL 语义），轮次缺失与存在分两条语句形状。
    const clearSql = round === null
      ? `UPDATE test_subject SET purge_in_progress = NONE, purge_workspace_snapshot = NONE,
           purge_round = NONE, purge_round_heartbeat = NONE
         WHERE subject = $subject AND purge_in_progress = true
           AND purge_round IS NONE AND purge_round_heartbeat IS NONE
         RETURN AFTER;`
      : `UPDATE test_subject SET purge_in_progress = NONE, purge_workspace_snapshot = NONE,
           purge_round = NONE, purge_round_heartbeat = NONE
         WHERE subject = $subject AND purge_in_progress = true
           AND purge_round = $round AND purge_round_heartbeat = $heartbeat
         RETURN AFTER;`;
    const cleared = rows(await db.query(
      clearSql,
      {
        subject,
        round,
        heartbeat: marked.purge_round_heartbeat ?? null,
      },
    ));
    if (cleared.length === 0) {
      throw new TestKitError("abort_in_progress", "轮次状态在核查期间变化（可能有新轮次接管），中止未生效；请重新评估", true);
    }
    return {
      subject,
      aborted: true,
      note: "已中止：删除尚未开始，标记已清除，续期恢复可用。"
        + "注意：若 purge 已执行过 IdP 禁用，账号停用不可经 test-kit 恢复（受限停用是单向的）；"
        + "该账号无法再登录，但登记与数据完整保留",
    };
  }

  // ---- internals ----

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
  private async report(actor: TestKitActor, db: Queryable, row: InviteRow) {
    if (!row.purged && row.status === "failed" && row.errorCode === INVITE_PROVISIONING_CONFLICT) {
      throw new TestKitError(INVITE_PROVISIONING_CONFLICT, "工作区开通暂未完成，请使用原请求重试", true);
    }
    if (!row.purged && row.status === "failed" && row.errorCode === INVITE_PROVISIONING_REPAIR) {
      throw new TestKitError(INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE);
    }
    if (row.status === "failed" && row.managed) return this.reportManagedFailure(row);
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

  private async reportManagedFailure(row: InviteRow) {
    const cleaned = row.purged || await (async () => {
      const deps = await this.deps.reaperDeps();
      return purgeFailedTestKitInvitation(deps, row.key);
    })().catch(() => false);
    if (!cleaned && row.errorCode === "invite-interrupted"
      && (await this.inviteRow(this.systemDb(), row.key))?.errorCode === INVITE_PROVISIONING_REPAIR) {
      throw new TestKitError(INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE);
    }
    if (!cleaned) return { ...this.processing(row.email), next: "正在自动清理开通产物：稍后用同一 email 调 test_kit_status" };
    return { email: row.email, status: "failed", activationUrl: null, next: "开通失败，测试工作区和权限已自动清理；请换一个新别名重试" };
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
    return {
      ...base,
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
    return new Date((row.createdAtMs || this.now().getTime()) + TEST_KIT_TTL_DAYS * DAY_MS);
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
