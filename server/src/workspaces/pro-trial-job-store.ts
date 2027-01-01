import { type DateTime, RecordId } from "surrealdb";
import type { TrialJobProgress, TrialJobResult, TrialJobStatus } from "@surreal-ck/shared/pro-trial-job";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { HttpError } from "../http-error";
import { stableSha256 } from "../quota/canonical";
import type { TrialStart } from "./pro-trial";

type JobError = Extract<TrialJobStatus, { state: "failed" }>["error"];
type Row = {
  id: RecordId<"pro_trial_job", string>;
  subject: string;
  email?: string;
  account_key: string;
  request_key: string;
  offer_revision: string;
  name: string;
  slug: string;
  state: TrialJobStatus["state"];
  available_at?: DateTime;
  progress?: TrialJobProgress;
  result?: TrialJobResult;
  error?: JobError;
};
type Query = { query(sql: string, vars?: Record<string, unknown>): Promise<unknown> };

// 与新库模板槽数一致。排队只估到领取时刻，未认领时不知道会否命中备用库。
export const TRIAL_CONCURRENCY = 2;

export function queueWait(active: TrialJobProgress[], ahead: number, deferred: number) {
  const lanes = Array.from({ length: TRIAL_CONCURRENCY }, (_, i) => {
    const p = active[i];
    if (!p) return [0, 0];
    if (p.stage === "templates" && p.remainingSeconds && p.completed < p.total) {
      const remaining = Math.ceil(p.remainingSeconds);
      return [remaining, remaining + 5];
    }
    if (["members", "entitlements", "activation"].includes(p.stage)) return [1, 5];
    return [5, 50];
  });
  const estimate = (index: number, seconds: number) => {
    const ends = lanes.map(l => l[index]!);
    // 两个槽先填平时间差，剩余整轮可直接折算。
    ends.sort((a, b) => a - b);
    const first = Math.min(ahead, Math.ceil((ends[1]! - ends[0]!) / seconds));
    ends[0] = ends[0]! + first * seconds;
    ends.sort((a, b) => a - b);
    const rest = ahead - first;
    return Math.max(deferred, ends[rest % TRIAL_CONCURRENCY]! + Math.floor(rest / TRIAL_CONCURRENCY) * seconds);
  };
  const maxSeconds = estimate(1, 50);
  return maxSeconds ? { minSeconds: estimate(0, 5), maxSeconds } : undefined;
}

const table = "pro_trial_job";
const record = (id: string) => new RecordId(table, id);
const first = (response: unknown) => (response as [Row?])[0];
const leaseGuard = 'state = "running" AND lease = $lease AND available_at > time::now()';
const leaseDuration = "45s";

export type LeasedTrialJob = { id: string; lease: string; input: TrialStart };

export interface TrialJobStore {
  enqueue(input: TrialStart): Promise<string>;
  status(subject: string, id: string): Promise<TrialJobStatus | null>;
  take(active?: readonly string[]): Promise<LeasedTrialJob | null>;
  heartbeat(job: LeasedTrialJob): Promise<boolean>;
  progress(job: LeasedTrialJob, progress: TrialJobProgress): Promise<void>;
  finish(job: LeasedTrialJob, status: Extract<TrialJobStatus, { state: "succeeded" | "failed" }>): Promise<void>;
  defer(job: LeasedTrialJob): Promise<void>;
}

export class SurrealTrialJobStore implements TrialJobStore {
  constructor(private readonly getDb: () => Promise<Query> = () => getRootDatabaseSession("_system")) {}

  private async write(sql: string, vars: Record<string, unknown>) {
    const db = await this.getDb();
    return retryAtomicConflict(() => db.query(sql, vars), undefined, 4, 4_000);
  }

  async enqueue(input: TrialStart) {
    const jobId = stableSha256(JSON.stringify([input.accountKey, input.key]));
    // ProTrialJobs.submit rechecks current authority before an explicit resubmission.
    const response = await this.write(`
      BEGIN;
      LET $old = (SELECT * FROM ONLY $id);
      IF $old = NONE {
        CREATE $id SET subject = $subject, email = $email, account_key = $accountKey,
          request_key = $key, offer_revision = $offerRevision, name = $name, slug = $slug,
          state = "queued", available_at = time::now();
      } ELSE IF $old.subject = $subject AND $old.name = $name AND $old.slug = $slug
        AND $old.state = "failed"
        AND ($old.error.retryable = true OR $old.error.code = "trial-forbidden"
          OR ($old.error.code = "trial-offer-changed" AND $old.offer_revision != $offerRevision)) {
        UPDATE $id SET state = "queued", available_at = time::now(), email = $email,
          offer_revision = $offerRevision, progress = NONE, error = NONE;
      };
      RETURN { job: (SELECT * FROM ONLY $id) };
      COMMIT;
    `, { ...input, id: record(jobId) });
    const row = (response as { job?: Row }[]).find(value => value?.job)?.job;
    if (!row) throw new Error("trial job registration returned no result");
    if (row.subject !== input.subject || row.name !== input.name || row.slug !== input.slug) {
      throw new HttpError(409, "trial-request-conflict", "试用请求与原申请不一致");
    }
    if (row.offer_revision !== input.offerRevision) {
      throw new HttpError(409, "trial-offer-changed", "试用配置已变更，请重新核对范围");
    }
    return jobId;
  }

  async status(subject: string, id: string): Promise<TrialJobStatus | null> {
    const db = await this.getDb();
    const row = first(await db.query("SELECT * FROM ONLY $id WHERE subject = $subject;", { id: record(id), subject }));
    if (!row) return null;
    switch (row.state) {
      case "queued": {
        // 先核验发起人，仅返回时间范围。排队期间才读取队列，不向浏览器暴露其他任务。
        const [running, counts, delay] = await db.query(`
          SELECT progress FROM pro_trial_job WHERE state = "running" AND available_at > time::now()
            LIMIT ${TRIAL_CONCURRENCY};
          SELECT count() AS ahead FROM pro_trial_job WHERE state INSIDE ["queued", "running"]
            AND available_at <= time::now() AND available_at < $available GROUP ALL;
          RETURN IF $available > time::now() { duration::secs($available - time::now()) + 1 } ELSE { 0 };
        `, { available: row.available_at }) as [{ progress?: TrialJobProgress }[], { ahead: number }[], number];
        const wait = queueWait(running.map(r => r.progress ?? { stage: "quota" }), counts[0]?.ahead ?? 0, delay);
        return wait ? { state: "queued", wait } : { state: "queued" };
      }
      case "running": return { state: "running", progress: row.progress ?? { stage: "quota" } };
      case "succeeded":
        if (!row.result) throw new Error("trial job missing result");
        return { state: "succeeded", result: row.result };
      case "failed":
        if (!row.error) throw new Error("trial job missing error");
        return { state: "failed", error: row.error };
    }
  }

  async take(active: readonly string[] = []): Promise<LeasedTrialJob | null> {
    const lease = crypto.randomUUID();
    const response = await this.write(`
      BEGIN;
      LET $next = (SELECT id, available_at FROM pro_trial_job
        WHERE state INSIDE ["queued", "running"] AND available_at <= time::now() AND id NOT IN $active
        ORDER BY available_at LIMIT 1)[0];
      IF $next != NONE {
        UPDATE $next.id SET state = "running", lease = $lease, available_at = time::now() + ${leaseDuration};
      };
      RETURN { job: IF $next = NONE { NONE } ELSE { SELECT * FROM ONLY $next.id },
        waitMs: IF $next != NONE { duration::millis(time::now() - $next.available_at) } ELSE { NONE } };
      COMMIT;
    `, { lease, active: active.map(record) });
    const taken = (response as { job?: Row; waitMs?: number }[]).find(value => value?.job);
    const row = taken?.job;
    if (!row) return null;
    console.info("[pro-trial] queue timing", { slug: row.slug, waitMs: taken?.waitMs });
    return { id: row.id.id, lease, input: {
      subject: row.subject, email: row.email ?? "", accountKey: row.account_key, name: row.name,
      slug: row.slug, key: row.request_key, offerRevision: row.offer_revision,
    } };
  }

  async heartbeat(job: LeasedTrialJob) {
    return Boolean(first(await this.write(`
      UPDATE ONLY $id SET available_at = time::now() + ${leaseDuration} WHERE ${leaseGuard} RETURN AFTER;
    `, { id: record(job.id), lease: job.lease })));
  }

  async progress(job: LeasedTrialJob, progress: TrialJobProgress) {
    await this.write(`UPDATE $id SET progress = $progress WHERE ${leaseGuard};`, { id: record(job.id), lease: job.lease, progress });
  }

  async finish(job: LeasedTrialJob, status: Extract<TrialJobStatus, { state: "succeeded" | "failed" }>) {
    const outcome = status.state === "succeeded" ? "result = $result" : "error = $error";
    await this.write(`
      UPDATE $id SET state = $state, ${outcome}, lease = NONE, available_at = NONE, email = NONE, progress = NONE
      WHERE ${leaseGuard};
    `, { id: record(job.id), lease: job.lease, ...status });
  }

  async defer(job: LeasedTrialJob) {
    await this.write(`
      UPDATE $id SET state = "queued", lease = NONE, available_at = time::now() + 10s
      WHERE ${leaseGuard};
    `, { id: record(job.id), lease: job.lease });
  }
}
