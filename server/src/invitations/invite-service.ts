import { refillPriority } from "../workspaces/refill-priority";
import { createOpsInvitationSchema, type CreateOpsInvitation } from "@surreal-ck/shared";
import { stableSha256 } from "../quota/canonical";
import type { PlatformOperatorCapability } from "@surreal-ck/shared/native-quota";
import type { WorkspaceCreator } from "../workspaces/create-workspace";
import type { ProductEntitlementService } from "../product-entitlement/service";
import type { AiAllowanceService } from "../ai-allowance/service";
import type { EnsureUserResult, HttpIdpAdminClient, IdpAdminClientSource } from "./idp-admin-client";
import { IdpAdminError } from "./idp-admin-client";
import type { InviteAuditStore, InviteAuditRow, InviteExecution, InviteOutcome } from "./invite-store";
import { runningTestKitProvisions, TEST_KIT_KEY_PREFIX, testKitInviteKey } from "../test-kit/provision-state";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR, INVITE_PROVISIONING_STALE, PROVISIONING_REPAIR_MESSAGE, WorkspaceProvisioningConflict } from "../workspaces/provisioning-conflict";
import { AtomicConflictTimeout } from "../db/atomic-conflict-retry";
import { TrialDeliveryStageError } from "../workspaces/pro-trial-delivery-stage";
import { PROVISIONING_BUDGET_MS, ProvisioningBudget } from "../workspaces/provisioning-budget";
import { PROVISIONING_LEASE_TTL_MS, PROVISIONING_RECOVERY_SWEEP_MS, startProvisioningHeartbeat } from "../workspaces/provisioning-lease";

export class InviteError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InviteError";
  }
}

export type InviteActor = Readonly<{
  subject: string;
  capabilities: readonly PlatformOperatorCapability[];
}>;

export type InviteCollect = Readonly<{
  idempotencyKey: string;
  status: "processing" | "completed" | "failed";
  /** 一次性收取：仅首次成功 collect 返回 URL，其余情况为 null。 */
  activationUrl: string | null;
  /** 已被收取过的时刻；从未收取为 null。 */
  deliveredAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}>;

export type InviteResult = Readonly<{
  resumed?: true;
  idempotencyKey: string;
  status: "completed" | "failed" | "processing";
  replayed: boolean;
  user: {
    id: string;
    email: string;
    status: string;
    outcome: "created" | "reused";
  } | null;
  workspace: {
    slug: string;
    dbName: string;
    outcome: "created" | "reused";
  } | null;
  entitlement: {
    planKey: string;
    productPlanRevisionId: string;
    billingAccountKey: string;
  } | null;
  aiAllowance: InviteOutcome["aiAllowance"] | null;
  delivery: {
    channel: "activation_url" | "email" | "none";
    /** 一次性激活链接：仅「任务完成且链接尚未被收取」的本次响应携带；重放不携带。 */
    activationUrl: string | null;
    /** completed 且链接仍在库中待收取（调用 collect-delivery 一次性取回）。 */
    pendingCollect: boolean;
    note: string;
  };
}>;

type InviteDeps = Readonly<{
  /** 懒解析的 IdP 客户端来源：每次 provision 调用解析现行 token（密封仓优先于
      env 兜底），轮换无需重启即对下一次调用生效；解析为 null 表示未配置。 */
  idp: IdpAdminClientSource;
  workspaceCreator: WorkspaceCreator;
  products: Pick<ProductEntitlementService, "assign">;
  allowance: Pick<AiAllowanceService, "grant" | "balance">;
  store: InviteAuditStore;
  /** 缺省产品版本：pro_trial_configuration:current 批准的产品修订；无配置时返回 null。 */
  defaultProductRevision: () => Promise<string | null>;
  /**
   * 同步响应窗口：任务在该窗口内完成则随 POST 一并返回（旧契约）；
   * 超时返回 processing，任务继续在后台执行，调用方轮询 GET。
   * 默认 60s（低于 broker 105s 与边缘代理 120s 的硬上限）。
   */
  syncWindowMs?: number;
  /**
   * 升级前无执行租约的 processing 记录使用此阈值；新记录使用共享开通截止时间。
   */
  staleProcessingMs?: number;
}>;

function recordIdFor(idempotencyKey: string): string {
  return `ops_invitation:${stableSha256(idempotencyKey).slice(0, 40)}`;
}

function requestDigest(input: CreateOpsInvitation, testKit?: true): string {
  return stableSha256(JSON.stringify({
    email: input.email.trim().toLowerCase(),
    displayName: input.displayName,
    workspaceSlug: input.workspaceSlug,
    workspaceName: input.workspaceName ?? null,
    planKey: input.planKey,
    productPlanRevisionId: input.productPlanRevisionId ?? null,
    quotaPlanRevisionId: input.quotaPlanRevisionId ?? null,
    aiAllowance: testKit ? { ...input.aiAllowance, expiresAt: undefined } : input.aiAllowance,
    reason: input.reason,
  }));
}

const TIMED = "timed" as const;

function retryableInviteFailure(code: string | null): boolean {
  return code === INVITE_PROVISIONING_CONFLICT || code === INVITE_PROVISIONING_REPAIR || code === INVITE_PROVISIONING_STALE;
}

/** IdP 邀请 token 有效期（ma_hono provision/reissue 恒定 24h）。 */
const ACTIVATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const INVITE_RECOVERY_MAX_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function replayResult(row: InviteAuditRow): InviteResult {
  const o = row.outcome;
  const pendingCollect = row.status === "completed" && row.activationUrlPending;
  const note = row.recoveryBlocked
    ? "开通补偿无法核实归属，需联系运营人工处理；请勿重复提交"
    : row.errorCode === "invite-recovery-identity-changed"
      ? "身份与原开通申请不符，需联系运营核对；请勿重复提交"
    : row.status === "processing"
    ? "开通仍在进行：轮询本端点；完成后经 collect-delivery 一次性收取激活链接"
    : pendingCollect
      ? "重放返回既有结果；激活链接尚未收取，调用 collect-delivery 一次性获取"
      : row.status === "completed"
        ? "重放返回既有结果；激活链接已收取或本未签发"
        : row.errorCode === INVITE_PROVISIONING_CONFLICT
          ? "开通遇到事务冲突，请使用原请求重试"
          : row.errorCode === INVITE_PROVISIONING_STALE
            ? "开通执行已中断且无完成证据，请使用原请求重试"
            : row.errorCode === INVITE_PROVISIONING_REPAIR ? PROVISIONING_REPAIR_MESSAGE
              : "重放返回既有失败结果；换用新幂等键可重试";
  return {
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    ...(row.status === "completed" && row.resumed ? { resumed: true } : {}),
    replayed: true,
    user: o ? { id: o.idpUserId, email: row.email, status: o.idpUserStatus, outcome: o.userOutcome } : null,
    workspace: o?.workspaceDb && o.workspaceOutcome
      ? { slug: row.workspaceSlug ?? "", dbName: o.workspaceDb, outcome: o.workspaceOutcome }
      : null,
    entitlement: o?.productRevision
      ? { planKey: row.planKey, productPlanRevisionId: o.productRevision, billingAccountKey: `personal:${o.idpUserId}` }
      : null,
    aiAllowance: o?.aiAllowance ?? null,
    delivery: {
      channel: o?.deliveryChannel ?? "none",
      activationUrl: null,
      pendingCollect,
      note,
    },
  };
}

export class InviteService {
  private readonly syncWindowMs: number;
  private readonly staleProcessingMs: number;

  constructor(private readonly deps: InviteDeps) {
    this.syncWindowMs = deps.syncWindowMs ?? 60_000;
    this.staleProcessingMs = deps.staleProcessingMs ?? PROVISIONING_BUDGET_MS;
  }

  async provision(actor: InviteActor, input: CreateOpsInvitation, options?: { testKit: true; ttlHours?: number }): Promise<InviteResult> {
    if (options?.testKit
      ? input.idempotencyKey !== testKitInviteKey(input.email)
      : input.idempotencyKey.startsWith(TEST_KIT_KEY_PREFIX)) {
      throw new InviteError("invite-idempotency-key-reserved", "test-kit: 幂等键仅供测试工具使用");
    }
    const idp = await this.deps.idp();
    if (!idp) {
      throw new InviteError("invite-idp-not-configured", "IdP provision token 未配置（密封仓与 IDP_PROVISION_TOKEN 兜底均为空），无法代办开通");
    }
    const expiresAt = Date.parse(input.aiAllowance.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new InviteError("invite-allowance-expiry-invalid", "AI 额度有效期必须是将来时间");
    }

    const digest = requestDigest(input, options?.testKit);
    const recordId = recordIdFor(input.idempotencyKey);
    const workspaceName = input.workspaceName ?? input.displayName;
    const cancellationToken = options?.testKit ? crypto.randomUUID() : undefined;
    const budget = new ProvisioningBudget();
    const execution = this.newExecution(budget);

    const claim = await budget.run(() => this.deps.store.claim({
      recordId,
      execution,
      idempotencyKey: input.idempotencyKey,
      operatorSubject: actor.subject,
      authorizedCapability: "subscription.manage",
      email: input.email.trim().toLowerCase(),
      displayName: input.displayName,
      workspaceSlug: input.workspaceSlug,
      workspaceName,
      planKey: input.planKey,
      reason: input.reason,
      requestDigest: digest,
      testKitCancellationToken: cancellationToken,
      testKitTtlHours: options?.ttlHours,
      recoveryInput: input,
    }));
    if (claim.kind === "existing") {
      const row = claim.row;
      if (options?.testKit && row.operatorSubject !== actor.subject) {
        throw new InviteError("not_owned", "该邮箱已被其他 agent 用于开通测试账号");
      }
      if (options?.testKit && (row.status === "completed" || (row.status === "processing" && !row.executionUntil))) return replayResult(row);
      const legacyRepair = options?.testKit && row.status === "failed" && row.errorCode === INVITE_PROVISIONING_REPAIR
        && !row.executionUntil && !row.repairRequestDigest;
      if (legacyRepair && !row.repairWorkspace) throw new InviteError(INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE);
      // 旧测试物料摘要包含未单独持久化的额度截止时间；审批后用原始请求字段核对，原摘要保留。
      const matches = legacyRepair
        ? row.email === input.email.trim().toLowerCase() && row.displayName === input.displayName
          && row.workspaceSlug === input.workspaceSlug && row.workspaceName === workspaceName
          && row.planKey === input.planKey && row.reason === input.reason
        : (row.repairRequestDigest ?? row.requestDigest) === digest;
      if (!matches) {
        if (options?.testKit && row.status === "failed" && !retryableInviteFailure(row.errorCode)) return replayResult(row);
        throw new InviteError("invite-conflict", "幂等键已用于其他请求");
      }
      if (row.status === "failed" && retryableInviteFailure(row.errorCode)) {
        const resumed = await budget.run(() => this.deps.store.resumeConflict(row.id, actor.subject, execution, legacyRepair ? digest : undefined));
        if (!resumed) {
          const current = await this.deps.store.byKey(input.idempotencyKey) ?? row;
          if (current.errorCode === INVITE_PROVISIONING_REPAIR
            || (current.repairWorkspace && current.errorCode === INVITE_PROVISIONING_CONFLICT)) {
            throw new InviteError(INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE);
          }
          return replayResult(current);
        }
        return this.runWithWindow(actor, input, row.id, workspaceName, expiresAt, idp, true, budget, execution, resumed.cancellationToken, resumed.userId, row.repairWorkspace, row.resumed);
      }
      if (row.status === "processing") {
        const startedAt = row.processingSince ?? row.createdAt;
        const staleBefore = new Date(Date.now() - this.staleProcessingMs);
        const stale = row.executionUntil ? Date.parse(row.executionUntil) <= Date.now()
          : !startedAt || Date.parse(startedAt) < staleBefore.getTime();
        // 仍在执行：直接回 processing 供轮询（旧契约的 invite-in-progress 409 改为可轮询 200）。
        if (!stale) return replayResult(row);
        // 僵死行（上轮请求被断连杀死）：CAS 抢续跑权，失败者只读不回写。
        const resumed = await budget.run(() => this.deps.store.markProcessing(row.id, staleBefore, execution));
        if (!resumed) return replayResult(row);
        return this.runWithWindow(actor, input, row.id, workspaceName, expiresAt, idp, true, budget, execution, resumed.cancellationToken, resumed.userId, row.repairWorkspace);
      }
      return replayResult(row);
    }

    return this.runWithWindow(actor, input, recordId, workspaceName, expiresAt, idp, false, budget, execution, cancellationToken);
  }

  /**
   * 竞速窗：execute 全链路为幂等步骤，可安全地在「调用方断连后继续跑」。
   * 窗口内完成 → 同步返回结果（旧契约）；超时 → 返回 processing，任务不脱管。
   * 后台分支的错误只落库（status=failed），不再抛给已断开的响应。
   */
  private async runWithWindow(
    actor: InviteActor,
    input: CreateOpsInvitation,
    recordId: string,
    workspaceName: string,
    expiresAtMs: number,
    idp: HttpIdpAdminClient,
    replayed: boolean,
    budget: ProvisioningBudget,
    execution: InviteExecution,
    cancellationToken?: string,
    resumedUserId?: string,
    repairing?: boolean,
    recovering?: boolean,
  ): Promise<InviteResult> {
    const stopHeartbeat = this.heartbeat(recordId, execution, budget);
    if (cancellationToken) runningTestKitProvisions.add(input.idempotencyKey);
    // 让在途补池事务在 IdP 建号期间收尾。由真实任务释放，不能随 processing 响应释放。
    const leave = input.trialReady ? undefined : refillPriority.enter();
    const task = this.execute(actor, input, recordId, workspaceName, expiresAtMs, idp, budget, execution, cancellationToken, resumedUserId, repairing, recovering)
      .catch(async (error: unknown): Promise<typeof TIMED> => {
        const inviteCode = error instanceof InviteError ? error.code : null;
        const retryable = error instanceof WorkspaceProvisioningConflict || error instanceof AtomicConflictTimeout
          || (error instanceof TrialDeliveryStageError && error.outcome === "timeout")
          || (repairing && inviteCode === INVITE_PROVISIONING_CONFLICT);
        const code = retryable ? INVITE_PROVISIONING_CONFLICT
          : repairing ? INVITE_PROVISIONING_REPAIR
          : inviteCode ?? (error instanceof IdpAdminError ? error.code : "invite-internal-error");
        const message = error instanceof Error ? error.message : String(error);
        // 冲突重试超时（AtomicConflictTimeout）与投递超时同样必须落 failed：
        // 不落库行就卡在 processing，execution_until 到期前所有重试只回 replay——
        // 客户端被告知 retryable 却空转整个租约窗口（employee_trigger 73 秒事故根因）。
        // 超时分支的在途僵尸操作由执行栅栏（EXECUTION_FENCE）隔离：续跑 CAS 换掉
        // execution 后僵尸写不再落地，而 saga 步骤幂等，重驱安全。
        // 不走 budget.run：预算耗尽本身就是最常见的触发场景之一，终态落库不能再被预算挡住。
        // 安全性由 SQL 的 EXECUTION_FENCE 保证——execution 被续跑换掉后此次写入零行生效。
        await this.deps.store.fail(recordId, code, message, execution).catch(() => undefined);
        if (code === INVITE_PROVISIONING_REPAIR && repairing) throw new InviteError(code, PROVISIONING_REPAIR_MESSAGE);
        if (cancellationToken && !retryable && code !== INVITE_PROVISIONING_REPAIR) return TIMED;
        throw retryable || error instanceof InviteError || error instanceof IdpAdminError
          ? new InviteError(code, message)
          : error;
      }).finally(() => {
        leave?.();
        stopHeartbeat();
        if (cancellationToken) runningTestKitProvisions.delete(input.idempotencyKey);
      });
    const raced = await Promise.race([task, sleep(this.syncWindowMs).then(() => TIMED)]);
    if (raced === TIMED) {
      task.catch(() => undefined); // 后台分支的拒绝已被 catch 内落库，这里只抑制 unhandled
      return {
        idempotencyKey: input.idempotencyKey,
        status: "processing",
        replayed,
        user: null,
        workspace: null,
        entitlement: null,
        aiAllowance: null,
        delivery: {
          channel: "none",
          activationUrl: null,
          pendingCollect: false,
          note: "开通仍在进行：轮询 GET /api/ops/invitations/:key；完成后经 collect-delivery 一次性收取激活链接",
        },
      };
    }
    // 同步窗内完成且携带激活链接：标记为已收取，collect-delivery 不再重复下发。
    if (raced.delivery.activationUrl && !cancellationToken) {
      await this.deps.store.collectActivationUrl(recordId).catch(() => undefined);
    }
    if (cancellationToken && raced.delivery.activationUrl) {
      return { ...raced, delivery: { ...raced.delivery, activationUrl: null, pendingCollect: true } };
    }
    return replayed ? { ...raced, replayed: true } : raced;
  }

  startInvitationRecovery(protectedEmails: string[]): { stop(): void } {
    let running = false;
    let stopped = false;
    const tick = async () => {
      if (running || stopped) return;
      running = true;
      try {
        await this.recoverInvitations(protectedEmails);
      } catch (error) {
        console.warn("[invitation-recovery] sweep failed", { errorClass: error instanceof Error ? error.constructor.name : "NonError" });
      } finally {
        running = false;
      }
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, PROVISIONING_RECOVERY_SWEEP_MS);
    return { stop() { stopped = true; clearInterval(timer); } };
  }

  async recoverInvitations(protectedEmails: string[] = []): Promise<void> {
    const store = this.deps.store;
    if (!store.listRecoveries || !store.claimRecovery || !store.failRecovery) return;
    for (const recordId of await store.listRecoveries(protectedEmails)) {
      const budget = new ProvisioningBudget();
      const execution = this.newExecution(budget);
      const claim = await store.claimRecovery(recordId, execution, protectedEmails);
      if (!claim) continue;
      const parsed = createOpsInvitationSchema.safeParse(claim.input);
      const input = parsed.success ? parsed.data : null;
      const expiresAt = input ? Date.parse(input.aiAllowance.expiresAt) : 0;
      if (!input || expiresAt <= Date.now() || (claim.testKit && !claim.cancellationToken)
        || claim.attempts > INVITE_RECOVERY_MAX_ATTEMPTS || recordIdFor(claim.key) !== recordId
        || input.idempotencyKey !== claim.key
        || (claim.testKit ? testKitInviteKey(input.email) !== claim.key : claim.key.startsWith(TEST_KIT_KEY_PREFIX))
        || requestDigest(input, claim.testKit || undefined) !== claim.digest) {
        await store.failRecovery(recordId, execution, claim.attempts > INVITE_RECOVERY_MAX_ATTEMPTS
          ? claim.testKit ? "invite-recovery-attempt-limit" : INVITE_PROVISIONING_STALE
          : "invite-recovery-input-unusable");
        continue;
      }
      const stopHeartbeat = this.heartbeat(recordId, execution, budget);
      try {
        const idp = await budget.run(() => this.deps.idp());
        if (!idp) continue;
        await this.execute({ subject: claim.operator, capabilities: ["subscription.manage"] }, input,
          recordId, input.workspaceName ?? input.displayName, expiresAt, idp, budget, execution,
          claim.cancellationToken, claim.userId, false, true);
      } catch (error) {
        const permanent = error instanceof InviteError && !retryableInviteFailure(error.code)
          || error instanceof IdpAdminError && error.status !== undefined && error.status < 500 && error.status !== 429;
        if (permanent) await store.failRecovery(recordId, execution, error.code);
      } finally {
        stopHeartbeat();
      }
    }
  }

  private newExecution(budget: ProvisioningBudget): InviteExecution {
    const ttl = this.deps.store.renewExecution ? PROVISIONING_LEASE_TTL_MS : budget.remaining();
    return { id: crypto.randomUUID(), deadline: new Date(Date.now() + ttl) };
  }

  private heartbeat(recordId: string, execution: InviteExecution, budget: ProvisioningBudget) {
    const store = this.deps.store;
    const renew = store.renewExecution?.bind(store);
    return renew ? startProvisioningHeartbeat(signal => {
      budget.remaining();
      return renew(recordId, execution, signal);
    }, error => budget.loseLease(error))
      : () => {};
  }

  private async execute(
    actor: InviteActor,
    input: CreateOpsInvitation,
    recordId: string,
    workspaceName: string,
    expiresAtMs: number,
    idp: HttpIdpAdminClient,
    budget: ProvisioningBudget,
    execution: InviteExecution,
    cancellationToken?: string,
    resumedUserId?: string,
    repairing?: boolean,
    recovering?: boolean,
  ): Promise<InviteResult> {
    // 1) IdP：建用户或幂等复用；仅新建返回一次性 activation_url。
    const ensured: EnsureUserResult = await budget.run(async signal => {
      if (repairing) {
        const user = await idp.findUserByEmail(input.email, signal).catch(error => {
          if (error instanceof IdpAdminError && error.status !== 429 && (error.status ?? 0) < 500) throw error;
          throw new InviteError(INVITE_PROVISIONING_CONFLICT, "身份系统暂不可用，请使用原请求重试");
        });
        if (!user || user.id !== resumedUserId) throw new InviteError(INVITE_PROVISIONING_REPAIR, PROVISIONING_REPAIR_MESSAGE);
        return { user, created: false, activationUrl: null };
      }
      if (recovering && !cancellationToken && resumedUserId) {
        const user = await idp.findUserByEmail(input.email, signal);
        if (!user || user.id !== resumedUserId) {
          throw new InviteError("invite-recovery-identity-changed", "身份与原申请不符，需运营人工核对");
        }
        return { user, created: false, activationUrl: null };
      }
      return idp.ensureUser({
        signal,
        email: input.email,
        displayName: input.displayName,
        ...(cancellationToken ? { cancellationToken } : {}),
      });
    });
    const user = ensured.user;
    if (cancellationToken && (resumedUserId ? user.id !== resumedUserId : !ensured.created)) {
      throw new InviteError("email_in_use", "该邮箱在身份系统已有账号；请换一个未用过的邮箱");
    }
    // 一次性激活链接：拿到就先落行——此后任务被断连/超时打断，续跑或
    // collect-delivery 仍能救回（否则链接随请求死亡永久丢失）。新建用户时同一次写入记下其 id，
    // 执行中断/失败后可凭行找回「本行建出的用户」做清理归因（测试物料自助收养用）。
    let activationUrl = ensured.activationUrl;
    if (cancellationToken && ensured.created) {
      await budget.run(signal => this.deps.store.saveActivationUrl(recordId, ensured.activationUrl, user.id, execution, signal));
    } else {
      if (!activationUrl) activationUrl = await budget.run(() => this.deps.store.storedActivationUrl(recordId));
      if (!cancellationToken) {
        await budget.run(signal => this.deps.store.saveActivationUrl(recordId, activationUrl, user.id, execution, signal));
      }
    }

    // trialReady：不建工作区/权益/额度——只交付「已激活可登录、零工作区」的用户，
    // 试用资格授予由调用方补足（test-kit 在完成后写计费账户与 eligibility）。
    if (input.trialReady) {
      const outcome: InviteOutcome = {
        idpUserId: user.id,
        idpUserStatus: user.status,
        userOutcome: ensured.created ? "created" : "reused",
        trialReady: true,
        aiAllowance: null,
        deliveryChannel: activationUrl ? "activation_url" : "none",
        activationUrlIssued: activationUrl !== null,
      };
      await budget.run(signal => this.deps.store.complete(recordId, outcome, execution, signal));
      return {
        idempotencyKey: input.idempotencyKey,
        status: "completed",
        replayed: false,
        user: { id: user.id, email: user.email, status: user.status, outcome: outcome.userOutcome },
        workspace: null,
        entitlement: null,
        aiAllowance: null,
        delivery: {
          channel: activationUrl ? "activation_url" : "none",
          activationUrl,
          pendingCollect: false,
          note: activationUrl
            ? "激活链接已随本响应一次性下发（转交用户激活；不再次返回）"
            : "用户已存在（幂等复用），不重复签发激活链接",
        },
      };
    }

    // 2) workspace bootstrap：manual 商业套餐分配（非售假——不产生付费事实），
    //    subjectToken 缺省 → 跳过 scope 换发，用户激活后自行登录进入。
    let workspaceDb: string;
    let workspaceOutcome: "created" | "reused";
    budget.remaining();
    const created = await this.deps.workspaceCreator.createWorkspace({
      operationId: recordId,
      budget,
      subject: user.id,
      email: user.email,
      name: workspaceName,
      slug: input.workspaceSlug,
      resourceSource: {
        planKey: input.planKey,
        sourceKind: "manual",
        // 显式选择的容量修订（如 trial_v2）；缺省走套餐 active_revision。
        ...(input.quotaPlanRevisionId ? { revisionId: input.quotaPlanRevisionId } : {}),
      },
    });
    if (created.kind === "created") {
      workspaceDb = created.dbName;
      workspaceOutcome = "created";
    } else if (created.kind === "slug-conflict") {
      const existing = await budget.run(() => this.deps.store.workspaceBySlug(input.workspaceSlug));
      if (existing && existing.status === "active" && existing.ownerSubject === user.id && existing.dbName
        && (!(repairing || recovering) || existing.provisioningOperation === recordId)) {
        workspaceDb = existing.dbName;
        workspaceOutcome = "reused";
      } else {
        throw new InviteError("invite-slug-taken", `workspace slug ${input.workspaceSlug} 已被其他主体占用`);
      }
    } else if (created.kind === "scope-update-failed") {
      workspaceDb = created.dbName;
      workspaceOutcome = "reused";
    } else {
      if (created.code === "workspace-provisioning-database-unverified") throw new WorkspaceProvisioningConflict(new Error(created.code));
      throw new InviteError(`invite-provisioning-${created.code}`, `workspace 供应失败：${created.message}`);
    }

    // 3) 内容权益：manual 订阅 + 绑定产品版本（subscription.manage，自带幂等与审计）。
    const productRevisionId = input.productPlanRevisionId ?? await budget.run(() => this.deps.defaultProductRevision());
    if (!productRevisionId) {
      throw new InviteError("invite-product-revision-missing", "未指定产品版本且无可用默认（pro_trial_configuration）");
    }
    await budget.run(() => this.deps.products.assign(
      { subject: actor.subject, capabilities: actor.capabilities },
      {
        workspaceSlug: input.workspaceSlug,
        billingAccountKey: `personal:${user.id}`,
        productPlanRevisionId: productRevisionId,
        reason: input.reason,
        idempotencyKey: `${input.idempotencyKey}:assign`,
      },
    ));

    // 4) AI 额度桶：period_key=invite:<key> 查重防重放重复授额（中途失败重试场景）。
    const periodKey = `invite:${input.idempotencyKey}`;
    const balance = await budget.run(() => this.deps.allowance.balance(workspaceDb));
    const existingBucket = balance.buckets.find((b) => b.period_key === periodKey);
    let bucketId: string | null = existingBucket ? String(existingBucket.id) : null;
    if (!existingBucket) {
      const granted = await budget.run(signal => this.deps.allowance.grant({
        db: workspaceDb,
        kind: "compensation",
        amount: input.aiAllowance.amount,
        label: input.aiAllowance.label,
        periodKey,
        effectiveFrom: new Date(),
        expiresAt: new Date(expiresAtMs),
        source: "ops-invite",
        idempotent: true,
        signal,
        operatorSubject: actor.subject,
      }));
      bucketId = granted.bucket ? String(granted.bucket) : null;
    }

    const outcome: InviteOutcome = {
      idpUserId: user.id,
      idpUserStatus: user.status,
      userOutcome: ensured.created ? "created" : "reused",
      workspaceDb,
      workspaceOutcome,
      productRevision: productRevisionId,
      contentAssigned: true,
      aiAllowance: {
        kind: "compensation",
        amount: input.aiAllowance.amount,
        periodKey,
        expiresAt: new Date(expiresAtMs).toISOString(),
        bucket: bucketId,
      },
      deliveryChannel: activationUrl ? "activation_url" : "none",
      activationUrlIssued: activationUrl !== null,
    };
    await budget.run(signal => this.deps.store.complete(recordId, outcome, execution, signal));

    return {
      idempotencyKey: input.idempotencyKey,
      status: "completed",
      replayed: false,
      user: { id: user.id, email: user.email, status: user.status, outcome: outcome.userOutcome },
      workspace: { slug: input.workspaceSlug, dbName: workspaceDb, outcome: workspaceOutcome },
      entitlement: {
        planKey: input.planKey,
        productPlanRevisionId: productRevisionId,
        billingAccountKey: `personal:${user.id}`,
      },
      aiAllowance: outcome.aiAllowance,
      delivery: {
        channel: activationUrl ? "activation_url" : "none",
        activationUrl,
        pendingCollect: false,
        note: activationUrl
          ? "激活链接已随本响应一次性下发（转交用户激活；不再次返回）"
          : "用户已存在（幂等复用），不重复签发激活链接",
      },
    };
  }

  async get(idempotencyKey: string): Promise<InviteResult | null> {
    const row = await this.deps.store.byKey(idempotencyKey);
    return row ? replayResult(row) : null;
  }

  /**
   * 一次性收取激活链接：仅 completed 且尚未收取才返回 URL，随即从行中清除。
   * processing → 返回空供继续轮询；failed → 附错误信息；重复收取 → 空 URL。
   */
  async collect(idempotencyKey: string, options?: { testKit: true }): Promise<InviteCollect | null> {
    const row = await this.deps.store.byKey(idempotencyKey);
    if (!row) return null;
    if (Boolean(options?.testKit) !== (idempotencyKey === testKitInviteKey(row.email))) return null;
    const res = await this.deps.store.collectActivationUrl(row.id);
    return {
      idempotencyKey,
      status: row.status,
      activationUrl: res.activationUrl,
      deliveredAt: res.deliveredAt,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
    };
  }

  /**
   * 激活链接重签发（断链/24h 过期补救）：对 completed 行取其 IdP 用户调
   * reissue-activation，新 URL 暂存回本行走 pendingCollect → collect-delivery
   * 一次性收取的原语义不变；行落 resent_at/resent_by 归因。
   * 重放去重：有未收取链接（pendingCollect）或上次重签发仍在 token 有效期内
   * 时直接返回既有结果不再铸新链——IdP 重签发会作废旧 token，重放铸新链
   * 只会把已交付的活链打死。收取后过期的重发属真实重签发，正常铸新链。
   */
  async resend(actor: InviteActor, idempotencyKey: string): Promise<InviteResult | null> {
    const row = await this.deps.store.byKey(idempotencyKey);
    if (!row) return null;
    if (idempotencyKey === testKitInviteKey(row.email)) return null;
    if (row.status === "processing") {
      throw new InviteError("invite-resend-while-processing", "开通仍在进行：待其完成后才可重签发激活链接");
    }
    if (row.status !== "completed" || !row.outcome) {
      throw new InviteError("invite-resend-invalid-state", `邀请状态 ${row.status} 无可重签发的交付物`);
    }
    if (row.activationUrlPending) {
      return replayResult(row);
    }
    if (row.resentAt && Date.now() - Date.parse(row.resentAt) < ACTIVATION_TOKEN_TTL_MS) {
      return replayResult(row);
    }

    const idp = await this.deps.idp();
    if (!idp) {
      throw new InviteError("invite-idp-not-configured", "IdP provision token 未配置（密封仓与 IDP_PROVISION_TOKEN 兜底均为空），无法代办开通");
    }

    let reissued: { user: { id: string; email: string; displayName: string; status: string }; activationUrl: string | null };
    try {
      reissued = await idp.reissueActivation(row.outcome.idpUserId);
    } catch (error) {
      if (error instanceof IdpAdminError && error.status === 409) {
        throw new InviteError("invite-already-activated", "用户已激活或已停用，不可重签发激活链接");
      }
      if (error instanceof IdpAdminError && error.status === 404) {
        throw new InviteError("invite-idp-user-missing", "IdP 侧查无该邀请用户（行内 idp_user_id 已失效）");
      }
      throw error;
    }
    if (!reissued.activationUrl) {
      throw new InviteError("invite-resend-no-url", "IdP 重签发未返回激活链接");
    }

    await this.deps.store.saveResentActivationUrl(row.id, reissued.activationUrl, actor.subject);

    const pending = replayResult({ ...row, activationUrlPending: true });
    return {
      ...pending,
      replayed: true,
      delivery: {
        ...pending.delivery,
        channel: "activation_url",
        note: "激活链接已重签发：调用 collect-delivery 一次性收取（旧链接已由 IdP 作废）",
      },
    };
  }
}
