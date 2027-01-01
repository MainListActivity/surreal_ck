import { refillPriority } from "./refill-priority";
import type { TrialJobAccepted, TrialJobStatus } from "@surreal-ck/shared/pro-trial-job";
import { HttpError } from "../http-error";
import { sendCompanyOpsAlert } from "../ops-alert/ops-alert";
import type { WorkspaceCreator } from "./create-workspace";
import { ProTrialService, type TrialStart, type TrialStore } from "./pro-trial";
import { TRIAL_CONCURRENCY, type LeasedTrialJob, type TrialJobStore } from "./pro-trial-job-store";
import { conflictReason } from "./provisioning-conflict";

const intervalMs = 2_000;
const heartbeatMs = 10_000;
// 结果未知的中断和重试耗尽的事务冲突，在这段时间内由任务自己接着完成，短于页面等待上限（12 分钟），之后仍会给出明确结果。
const resumeWindowMs = 10 * 60_000;

function detailOf(error: HttpError, key: string): unknown {
  const { details } = error;
  return typeof details === "object" && details !== null ? (details as Record<string, unknown>)[key] : undefined;
}

export class ProTrialJobs {
  constructor(
    private readonly jobs: TrialJobStore,
    private readonly trials: TrialStore,
    private readonly creator: WorkspaceCreator,
    private readonly now = Date.now,
    private readonly alert = sendCompanyOpsAlert,
    private readonly priority = refillPriority,
  ) {}

  /** 需要续跑的任务：首次执行时间和冲突次数。只在本进程记录，重启后重新计时。 */
  private readonly interrupted = new Map<string, { since: number; conflicts: number }>();

  private canResume(job: LeasedTrialJob, startedAt: number, error: HttpError) {
    const conflict = detailOf(error, "retryable") === true;
    if (!conflict && detailOf(error, "outcome") !== "unknown") return false;
    const entry = this.interrupted.get(job.id) ?? { since: startedAt, conflicts: 0 };
    this.interrupted.set(job.id, entry);
    const elapsedMs = this.now() - entry.since;
    if (conflict) {
      entry.conflicts += 1;
      console.warn("[pro-trial] job hit transaction conflict", {
        job: job.id, slug: job.input.slug, code: error.code, conflicts: entry.conflicts, elapsedMs, reason: conflictReason(error),
      });
    }
    return elapsedMs < resumeWindowMs;
  }

  /** 反复冲突后仍失败的开通要有人处理；告警发送失败不影响任务结束。 */
  private reportConflicts(job: LeasedTrialJob, code: string) {
    const entry = this.interrupted.get(job.id);
    if (!entry?.conflicts) return;
    void this.alert({
      key: `pro-trial-conflict:${job.id}`,
      severity: "critical",
      title: "工作区开通反复遇到事务冲突，最终失败",
      detail: { slug: job.input.slug, code, count: entry.conflicts, elapsedMs: this.now() - entry.since },
    }).catch(() => console.error("[pro-trial] conflict alert failed", { job: job.id }));
  }

  private wake?: () => void;

  async submit(input: TrialStart): Promise<TrialJobAccepted> {
    const leave = this.priority.enter();
    try {
      return await this.register(input);
    } finally {
      leave();
    }
  }

  private async register(input: TrialStart): Promise<TrialJobAccepted> {
    const started = performance.now();
    const offer = await this.trials.offer(input.subject, input.accountKey, input.key);
    if (offer.revision !== input.offerRevision) {
      throw new HttpError(409, "trial-offer-changed", "试用配置已变更，请重新核对范围");
    }
    const offered = performance.now();
    const jobId = await this.jobs.enqueue(input);
    console.info("[pro-trial] submit timing", { slug: input.slug, offerMs: Math.round(offered - started),
      enqueueMs: Math.round(performance.now() - offered) });
    // 覆盖正常领取间隙，消费者不可用时也只等一轮轮询。
    this.priority.deferFor(intervalMs);
    this.wake?.();
    return { jobId };
  }

  // 只在本进程交付的末段短等。通知不携带结果，超时、换租或失败均按原权限读库。
  private readonly finishing = new Map<string, { subject: string; done: AbortController }>();

  async status(subject: string, id: string): Promise<TrialJobStatus> {
    const local = this.finishing.get(id);
    if (local?.subject === subject) {
      const signal = local.done.signal;
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, 2_000);
        signal.addEventListener("abort", finish, { once: true });
      });
    }
    const status = await this.jobs.status(subject, id);
    if (!status) throw new HttpError(404, "trial-job-not-found", "开通任务不存在或不可访问");
    return status;
  }

  startWorker() {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    const schedule = (delay: number) => {
      timer = setTimeout(() => { void tick(); }, delay);
    };
    // 单循环逐个领取，交付独立续租。完成或入队只唤醒循环，不并发领取。
    const active = new Set<string>();
    const wake = () => {
      if (stopped) return;
      if (timer === undefined) pending = true;
      else {
        clearTimeout(timer);
        schedule(0);
      }
    };
    const tick = async () => {
      timer = undefined;
      pending = false;
      try {
        while (!stopped && active.size < TRIAL_CONCURRENCY) {
          const job = await this.jobs.take([...active]);
          if (!job || stopped || active.has(job.id)) break;
          active.add(job.id);
          void this.run(job, () => stopped)
            .catch(() => console.error("[pro-trial] job delivery failed"))
            .finally(() => {
              active.delete(job.id);
              wake();
            });
        }
      } catch {
        console.error("[pro-trial] job worker failed");
      } finally {
        if (!stopped) schedule(pending ? 0 : intervalMs);
      }
    };
    this.wake = wake;
    void tick();
    return { stop: () => {
      stopped = true;
      if (this.wake === wake) this.wake = undefined;
      clearTimeout(timer);
    } };
  }

  private async run(job: LeasedTrialJob, stopped: () => boolean) {
    let lost = false;
    let heartbeating = false;
    // 进度、心跳、结束状态写同一条 job，排成单写队列。
    let writes = Promise.resolve();
    const enqueue = (fn: () => Promise<void>) => {
      const next = writes.then(fn);
      writes = next.catch(() => undefined);
      return next;
    };
    const canWrite = () => !stopped() && !lost;
    const heartbeat = setInterval(() => {
      if (heartbeating || !canWrite()) return;
      heartbeating = true;
      void enqueue(async () => {
        if (canWrite()) lost = !await this.jobs.heartbeat(job);
      }).catch(() => {
        console.warn("[pro-trial] job heartbeat failed", { job: job.id });
      }).finally(() => { heartbeating = false; });
    }, heartbeatMs);

    const leave = this.priority.enter();
    const startedAt = this.now();
    const started = performance.now();
    let claimed: number | undefined;
    const local = { subject: job.input.subject, done: new AbortController() };
    const service = new ProTrialService(this.trials, {
      createWorkspace: input => this.creator.createWorkspace({
        ...input,
        onProgress: progress => {
          if (canWrite() && (progress.stage === "entitlements" || progress.stage === "activation")) {
            this.finishing.set(job.id, local);
          }
          return enqueue(async () => {
            if (canWrite()) await this.jobs.progress(job, progress);
          });
        },
      }),
    });

    try {
      let outcome: Extract<TrialJobStatus, { state: "succeeded" | "failed" }> | undefined;
      try {
        outcome = { state: "succeeded", result: await service.deliver(job.input, () => { claimed = performance.now(); }) };
      } catch (error) {
        const resumable = error instanceof HttpError && (error.code === "trial-provisioning"
          || this.canResume(job, startedAt, error));
        if (!resumable) {
          const failure = error instanceof HttpError ? error : new HttpError(503, "trial-delivery-failed", "试用尚未完成交付，请重试");
          const retryable = failure.status >= 500 || detailOf(failure, "retryable") === true;
          outcome = { state: "failed", error: { status: failure.status, code: failure.code, message: failure.message, retryable } };
        }
      }
      const delivered = performance.now();
      clearInterval(heartbeat);
      await writes;
      if (!canWrite()) return;
      if (outcome) {
        if (outcome.state === "failed") this.reportConflicts(job, outcome.error.code);
        this.interrupted.delete(job.id);
        await this.jobs.finish(job, outcome);
        // 成功落库后仍需轮询、成员列表及选库换票。仅让后台让行，不延迟任务响应。
        if (outcome.state === "succeeded") this.priority.deferFor(4_000);
        console.info("[pro-trial] worker timing", { slug: job.input.slug, outcome: outcome.state,
          claimMs: claimed === undefined ? undefined : Math.round(claimed - started),
          deliveryMs: Math.round(delivered - (claimed ?? started)), finishMs: Math.round(performance.now() - delivered) });
        return true;
      }
      else await this.jobs.defer(job);
    } finally {
      if (this.finishing.get(job.id) === local) this.finishing.delete(job.id);
      local.done.abort();
      leave();
      clearInterval(heartbeat);
    }
  }
}
