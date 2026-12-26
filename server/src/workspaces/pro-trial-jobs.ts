import type { TrialJobAccepted, TrialJobStatus } from "@surreal-ck/shared/pro-trial-job";
import { HttpError } from "../http-error";
import type { WorkspaceCreator } from "./create-workspace";
import { ProTrialService, type TrialStart, type TrialStore } from "./pro-trial";
import type { LeasedTrialJob, TrialJobStore } from "./pro-trial-job-store";

const intervalMs = 2_000;
const heartbeatMs = 10_000;
// 结果未知的中断在这段时间内由任务自己接着完成，短于页面等待上限（12 分钟），之后仍会给出明确结果。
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
  ) {}

  /** 出现结果未知中断的任务及首次执行时间。只在本进程记录，重启后重新计时。 */
  private readonly interrupted = new Map<string, number>();

  private canResume(id: string, startedAt: number) {
    const first = this.interrupted.get(id) ?? startedAt;
    this.interrupted.set(id, first);
    return this.now() - first < resumeWindowMs;
  }

  async submit(input: TrialStart): Promise<TrialJobAccepted> {
    const offer = await this.trials.offer(input.subject, input.accountKey, input.key);
    if (offer.revision !== input.offerRevision) {
      throw new HttpError(409, "trial-offer-changed", "试用配置已变更，请重新核对范围");
    }
    return { jobId: await this.jobs.enqueue(input) };
  }

  async status(subject: string, id: string): Promise<TrialJobStatus> {
    const status = await this.jobs.status(subject, id);
    if (!status) throw new HttpError(404, "trial-job-not-found", "开通任务不存在或不可访问");
    return status;
  }

  startWorker() {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const job = await this.jobs.take();
        if (job && !stopped) await this.run(job, () => stopped);
      } catch {
        console.error("[pro-trial] job worker failed");
      } finally {
        if (!stopped) timer = setTimeout(() => { void tick(); }, intervalMs);
      }
    };
    void tick();
    return { stop: () => {
      stopped = true;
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

    const startedAt = this.now();
    const service = new ProTrialService(this.trials, {
      createWorkspace: input => this.creator.createWorkspace({
        ...input,
        onProgress: progress => {
          return enqueue(async () => {
            if (canWrite()) await this.jobs.progress(job, progress);
          });
        },
      }),
    });

    try {
      let outcome: Extract<TrialJobStatus, { state: "succeeded" | "failed" }> | undefined;
      try {
        outcome = { state: "succeeded", result: await service.deliver(job.input) };
      } catch (error) {
        const resumable = error instanceof HttpError && (error.code === "trial-provisioning"
          || detailOf(error, "outcome") === "unknown" && this.canResume(job.id, startedAt));
        if (!resumable) {
          const failure = error instanceof HttpError ? error : new HttpError(503, "trial-delivery-failed", "试用尚未完成交付，请重试");
          const retryable = failure.status >= 500 || detailOf(failure, "retryable") === true;
          outcome = { state: "failed", error: { status: failure.status, code: failure.code, message: failure.message, retryable } };
        }
      }
      clearInterval(heartbeat);
      await writes;
      if (!canWrite()) return;
      if (outcome) this.interrupted.delete(job.id);
      if (outcome) await this.jobs.finish(job, outcome);
      else await this.jobs.defer(job);
    } finally {
      clearInterval(heartbeat);
    }
  }
}
