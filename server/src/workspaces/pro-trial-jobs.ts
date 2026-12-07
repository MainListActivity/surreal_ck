import type { TrialJobAccepted, TrialJobStatus } from "@surreal-ck/shared/pro-trial-job";
import { HttpError } from "../http-error";
import type { WorkspaceCreator } from "./create-workspace";
import { ProTrialService, type TrialStart, type TrialStore } from "./pro-trial";
import type { LeasedTrialJob, TrialJobStore } from "./pro-trial-job-store";

const intervalMs = 2_000;
const heartbeatMs = 10_000;
const workerResponseTimeoutMs = 8 * 60_000;

export class ProTrialJobs {
  constructor(
    private readonly jobs: TrialJobStore,
    private readonly trials: TrialStore,
    private readonly creator: WorkspaceCreator,
  ) {}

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
    let progressWrite = Promise.resolve();
    const canWrite = () => !stopped() && !lost;
    const heartbeat = setInterval(() => {
      if (heartbeating || !canWrite()) return;
      heartbeating = true;
      void this.jobs.heartbeat(job).then(owned => { lost = !owned; }).catch(() => {
        console.warn("[pro-trial] job heartbeat failed", { job: job.id });
      }).finally(() => { heartbeating = false; });
    }, heartbeatMs);

    const service = new ProTrialService(this.trials, {
      createWorkspace: input => this.creator.createWorkspace({
        ...input,
        onProgress: progress => {
          progressWrite = progressWrite.catch(() => undefined).then(async () => {
            if (canWrite()) await this.jobs.progress(job, progress);
          });
          return progressWrite;
        },
      }),
    }, undefined, workerResponseTimeoutMs);

    try {
      let outcome: Extract<TrialJobStatus, { state: "succeeded" | "failed" }> | undefined;
      try {
        outcome = { state: "succeeded", result: await service.start(job.input) };
      } catch (error) {
        if (!(error instanceof HttpError && error.code === "trial-provisioning")) {
          const failure = error instanceof HttpError ? error : new HttpError(503, "trial-delivery-failed", "试用尚未完成交付，请重试");
          const retryable = failure.status >= 500 || (typeof failure.details === "object" && failure.details !== null
            && "retryable" in failure.details && failure.details.retryable === true);
          outcome = { state: "failed", error: { status: failure.status, code: failure.code, message: failure.message, retryable } };
        }
      }
      if (!canWrite()) return;
      if (outcome) await this.jobs.finish(job, outcome);
      else await this.jobs.defer(job);
    } finally {
      clearInterval(heartbeat);
    }
  }
}
