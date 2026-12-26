import { refillPriority } from "./refill-priority";
import { HttpError } from "../http-error";
import { AtomicConflictTimeout, isAtomicConflict } from "../db/atomic-conflict-retry";
import { TrialDeliveryStageError } from "./pro-trial-delivery-stage";
import type { WorkspaceCreator } from "./create-workspace";
import { WORKSPACE_QUOTA_DEFINITION_FAILED, WORKSPACE_PROVISIONING_CONFLICT, WORKSPACE_PROVISIONING_REPAIR, WorkspaceProvisioningConflict, WorkspaceProvisioningOwnershipLost } from "./provisioning-conflict";
import { ProvisioningBudget } from "./provisioning-budget";
import { ProvisioningLeaseLost } from "./provisioning-lease";

export type TrialOffer = {
  revision: string;
  productRevision: string;
  resourceRevision: string;
  resourcePlanKey: string;
  collections: { key: string; label: string }[];
  allowance: number;
  researchRate: number;
  rateRevision: number;
  capacity: { label: string; limit: number }[];
  reminderHours: number[];
  fixture: boolean;
};
export type TrialClaim = {
  id: string;
  accountId: string;
  subject: string;
  slug: string;
  name: string;
  startedAt: string;
  endsAt: string;
  offer: TrialOffer;
  state: "provisioning" | "active";
};
export type TrialReminderStatus = { endsAt: string; remainingMs: number };
export interface TrialStore {

  accounts(subject: string): Promise<{ key: string; name: string }[]>;
  offer(subject: string, accountKey: string, requestKey?: string): Promise<TrialOffer>;
  claim(input: { subject: string; accountKey: string; name: string; slug: string; key: string; offerRevision: string }, budget?: ProvisioningBudget): Promise<{ claim: TrialClaim; lease: string | null }>;
  status(subject: string, slug: string): Promise<{ state: string; remainingSeconds: number; startedAt: string; endsAt: string; allowance: number; collections: { key: string; label: string }[]; fixture: boolean; reminder: boolean; retention: string } | null>;
  reminder(subject: string, slug: string, nowMs: number): Promise<TrialReminderStatus | null>;
  finish(claim: TrialClaim, lease: string, success: boolean, budget?: ProvisioningBudget): Promise<void>;
}
export type TrialStart = { subject: string; email: string; accountKey: string; name: string; slug: string; key: string; offerRevision: string };

const START_RESPONSE_TIMEOUT_MS = 5_000;
const provisioning = () => new HttpError(409, "trial-provisioning", "试用正在交付，请使用原请求查询进度");

/** 账户资格与跨进程并发归 store；模板/native 配额归现有 creator；
 * 产品/内容/额度交付在 creator 的 activate 之前完成。 */
export class ProTrialService {
  constructor(private readonly store: TrialStore, private readonly creator: WorkspaceCreator, private readonly now: () => Date = () => new Date(),
    private readonly responseTimeoutMs = START_RESPONSE_TIMEOUT_MS) {}

  status(subject: string, slug: string) { return this.store.status(subject, slug); }

  reminder(subject: string, slug: string) { return this.store.reminder(subject, slug, this.now().getTime()); }

  accounts(subject: string) { return this.store.accounts(subject); }

  async preview(subject: string, accountKey: string, requestKey?: string) {
    const offer = await this.store.offer(subject, accountKey, requestKey);
    const start = this.now();
    return { ...offer, startedAt: start.toISOString(), endsAt: new Date(start.getTime() + 7 * 86400000).toISOString(), durationDays: 7,
      timezone: "UTC", excludes: ["专业模块", "自动充值和自动转付费"],
      expiry: "到期直接进入保留模式，自己的成果保留；全文与追问按当前权限重新核验。" };
  }

  async start(input: TrialStart) {
    let delivering = false;
    const execution = this.deliver(input, () => { delivering = true; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([execution, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(delivering ? provisioning() :
          new HttpError(503, "trial-start-timeout", "暂未确认试用请求，请使用原请求重试")), this.responseTimeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async deliver(input: TrialStart, onDelivery?: () => void) {
    // 从申请登记起让补池暂停，直到交付落库。内层 creator 仍独立保护其他入口。
    const leave = refillPriority.enter();
    return this.deliverTrial(input, onDelivery).finally(leave);
  }

  private async deliverTrial(input: TrialStart, onDelivery?: () => void) {
    const budget = new ProvisioningBudget();
    let claimed: Awaited<ReturnType<TrialStore["claim"]>>;
    try {
      claimed = await budget.run(() => this.store.claim(input, budget));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (isAtomicConflict(error)) throw new HttpError(409, "trial-claim-conflict", "试用申请遇到事务冲突，请使用原请求重试", { retryable: true }, { cause: error });
      const code = error instanceof AtomicConflictTimeout ? "trial-claim-timeout"
        : "trial-claim-failed";
      console.error("[pro-trial] claim failed", { slug: input.slug, code });
      throw new HttpError(503, code, "未能确认试用请求，请使用原请求重试");
    }
    const { claim, lease } = claimed;
    const active = { slug: claim.slug, startedAt: claim.startedAt, endsAt: claim.endsAt, state: "active" as const };
    if (!lease) {
      if (claim.state === "active") return active;
      throw provisioning();
    }
    onDelivery?.();
    const started = performance.now();
    let failure: HttpError | undefined;
    let releaseLease = true;
    try {
      const result = await this.creator.createWorkspace({
        subject: claim.subject, email: input.email, name: claim.name, slug: claim.slug,
        operationId: claim.id, budget,
        resourceSource: { planKey: claim.offer.resourcePlanKey, sourceKind: "trial", trial: {
          claimId: claim.id, billingAccountId: claim.accountId, productRevisionId: claim.offer.productRevision,
          resourceRevisionId: claim.offer.resourceRevision, researchRate: claim.offer.researchRate, rateRevision: claim.offer.rateRevision, fixture: claim.offer.fixture, leaseId: lease, startsAt: claim.startedAt, endsAt: claim.endsAt,
        } },
      });
      if (result.kind === "slug-conflict") throw new HttpError(409, "trial-delivery-slug-conflict", "试用交付时发现工作区短名已被使用");
      if (result.kind === "provisioning_error" && result.code === WORKSPACE_PROVISIONING_REPAIR) {
        throw new HttpError(409, result.code, result.message);
      }
      if (result.kind === "provisioning_error" && result.code === WORKSPACE_QUOTA_DEFINITION_FAILED) {
        throw new HttpError(503, result.code, result.message);
      }
      if (result.kind === "provisioning_error" || result.kind === "no-resource-source") {
        throw new HttpError(503, result.code, "试用尚未完成交付，请使用原请求重试");
      }
    } catch (error) {
      if (error instanceof ProvisioningLeaseLost) throw provisioning();
      // 超时和归属失效都不能断定交付失败：不释放租约，等到期后由任务接着原库完成。
      releaseLease = !(error instanceof AtomicConflictTimeout || error instanceof WorkspaceProvisioningOwnershipLost || (error instanceof TrialDeliveryStageError && error.outcome === "timeout"));
      failure = error instanceof HttpError ? error
        // 清理本身也冲突时，库和预留记录都还在：同一请求只会接手原库，不会另建一个。
        : releaseLease && (error instanceof WorkspaceProvisioningConflict || isAtomicConflict(error))
          ? new HttpError(409, WORKSPACE_PROVISIONING_CONFLICT, "工作区开通遇到事务冲突，请使用原请求重试", { retryable: true }, { cause: error })
          : new HttpError(503,
        error instanceof TrialDeliveryStageError ? error.code : releaseLease ? "trial-delivery-failed" : "trial-delivery-timeout",
        "试用尚未完成交付，请使用原请求重试", releaseLease ? undefined : { outcome: "unknown" });
      console.error("[pro-trial] delivery failed", { claim: claim.id, slug: claim.slug, code: failure.code,
        ...(error instanceof TrialDeliveryStageError ? { stage: error.stage } : {}), elapsedMs: Math.round(performance.now() - started) });
    }
    if (releaseLease) {
      try {
        await budget.run(() => this.store.finish(claim, lease, !failure, budget));
      } catch {
        console.error("[pro-trial] lease finalization failed", { claim: claim.id, slug: claim.slug, code: "trial-lease-finalization-failed" });
        failure ??= new HttpError(503, "trial-lease-finalization-failed", "暂未确认试用交付结果，请使用原请求重试");
      }
    }
    if (failure) throw failure;
    return active;
  }
}
