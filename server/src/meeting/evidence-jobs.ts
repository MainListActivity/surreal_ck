import { evidenceHash, evidenceJson, type EvidenceVault } from "./evidence-vault";

export type EvidenceJob = {
  /** correction 的 room 为「版本:内容摘要」，每次更正单独排队。 */
  kind: "roster" | "daily" | "correction";
  workspace: string;
  meeting: string;
  room: string;
  actor: string;
  at: string;
};

const scope = { workspace: "evidence-jobs", meeting: "finalization" };
type JobKey = Pick<EvidenceJob, "kind" | "workspace" | "meeting"> & { room?: string };
const keyFor = (job: JobKey) => evidenceHash(evidenceJson([job.kind, job.workspace, job.meeting,
  ...(job.kind === "correction" ? [job.room ?? ""] : [])])).toString("hex");

/**
 * 判断一次封存失败是否永久：返回放弃原因（如工作区已删除、会议已删除），返回 null 则继续重试。
 * 判定本身出错时按临时失败处理，绝不因查询异常放弃封存。
 */
export type EvidenceJobAbandonCheck = (job: EvidenceJob, error: unknown) => Promise<string | null>;

export class EvidenceJobs {
  private running?: Promise<void>;

  constructor(
    private readonly vault: EvidenceVault,
    private readonly finalize: (job: EvidenceJob) => Promise<void>,
    private readonly abandonReason?: EvidenceJobAbandonCheck,
  ) {}

  async enqueue(job: EvidenceJob) {
    await this.vault.create(scope, `pending/${keyFor(job)}`, evidenceJson(job));
  }

  async hasQueued(job: JobKey): Promise<boolean> {
    return await this.vault.read(scope, `pending/${keyFor(job)}`) !== null;
  }

  async queued(job: JobKey): Promise<EvidenceJob | undefined> {
    const key = keyFor(job);
    const bytes = await this.vault.read(scope, `pending/${key}`);
    if (!bytes) return;
    const recorded = JSON.parse(bytes.toString("utf8")) as EvidenceJob;
    if (keyFor(recorded) !== key) throw new Error("会议封存任务标识无效");
    return recorded;
  }

  async isFinished(job: JobKey): Promise<boolean> {
    return await this.vault.read(scope, `finished/${keyFor(job)}`) !== null;
  }

  resume() {
    this.running ??= this.drain().finally(() => { this.running = undefined; });
    return this.running;
  }

  start() {
    const tick = () => void this.resume().catch(() => {
      console.error("[meeting-evidence] 无法读取封存队列");
    });
    const timer = setInterval(tick, 30_000);
    timer.unref();
    tick();
  }

  private async drain() {
    const [pending, finished, abandoned] = await Promise.all([
      this.vault.list(scope, "pending"),
      this.vault.list(scope, "finished"),
      this.vault.list(scope, "abandoned"),
    ]);
    const complete = new Set([...finished, ...abandoned]);
    for (const key of pending) {
      if (complete.has(key) || !/^[a-f0-9]{64}$/u.test(key)) continue;
      let job: EvidenceJob | undefined;
      try {
        const bytes = await this.vault.read(scope, `pending/${key}`);
        if (!bytes) continue;
        job = JSON.parse(bytes.toString("utf8")) as EvidenceJob;
        if (keyFor(job) !== key) throw new Error("会议封存任务标识无效");
        await this.finalize(job);
        await this.vault.create(scope, `finished/${key}`, Buffer.from("完成"));
      } catch (error) {
        const reason = job ? await this.abandonReason?.(job, error).catch(() => null) : null;
        if (job && reason) {
          // 永久失败（工作区或会议已删除）：留下放弃记录，不再每 30 秒重试。
          await this.vault.create(scope, `abandoned/${key}`, evidenceJson({ reason, at: new Date().toISOString() }));
          console.warn("[meeting-evidence] 会议存证封存已放弃（永久失败）", {
            job: key, kind: job.kind, workspace: job.workspace, reason, ...describeError(error),
          });
          continue;
        }
        // 记录失败原因以便排障；只带任务类型、工作区库名与错误摘要，不带会议内容。
        console.error("[meeting-evidence] 会议存证封存失败，将重试", {
          job: key,
          kind: job?.kind,
          workspace: job?.workspace,
          ...describeError(error),
        });
      }
    }
  }
}

function describeError(error: unknown): { errorName: string; errorCode?: string; errorMessage: string } {
  const name = error instanceof Error ? error.name : typeof error;
  const code = typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return { errorName: name, ...(code ? { errorCode: code } : {}), errorMessage: message.slice(0, 200) };
}
