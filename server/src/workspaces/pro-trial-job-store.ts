import { RecordId } from "surrealdb";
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
  progress?: TrialJobProgress;
  result?: TrialJobResult;
  error?: JobError;
};
type Query = { query(sql: string, vars?: Record<string, unknown>): Promise<unknown> };

const table = "pro_trial_job";
const record = (id: string) => new RecordId(table, id);
const first = (response: unknown) => (response as [Row?])[0];
const leaseGuard = 'state = "running" AND lease = $lease AND available_at > time::now()';
const leaseDuration = "45s";

export type LeasedTrialJob = { id: string; lease: string; input: TrialStart };

export interface TrialJobStore {
  enqueue(input: TrialStart): Promise<string>;
  status(subject: string, id: string): Promise<TrialJobStatus | null>;
  take(): Promise<LeasedTrialJob | null>;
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
      case "queued": return { state: "queued" };
      case "running": return { state: "running", progress: row.progress ?? { stage: "quota" } };
      case "succeeded":
        if (!row.result) throw new Error("trial job missing result");
        return { state: "succeeded", result: row.result };
      case "failed":
        if (!row.error) throw new Error("trial job missing error");
        return { state: "failed", error: row.error };
    }
  }

  async take(): Promise<LeasedTrialJob | null> {
    const lease = crypto.randomUUID();
    const response = await this.write(`
      BEGIN;
      LET $next = (SELECT id FROM pro_trial_job
        WHERE state INSIDE ["queued", "running"] AND available_at <= time::now()
        ORDER BY available_at LIMIT 1)[0];
      IF $next != NONE {
        UPDATE $next.id SET state = "running", lease = $lease, available_at = time::now() + ${leaseDuration};
      };
      RETURN { job: IF $next = NONE { NONE } ELSE { SELECT * FROM ONLY $next.id } };
      COMMIT;
    `, { lease });
    const row = (response as { job?: Row }[]).find(value => value?.job)?.job;
    if (!row) return null;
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
