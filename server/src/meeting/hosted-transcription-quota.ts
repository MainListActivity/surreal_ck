import type { TranscriptAdmissionReason } from "@surreal-ck/shared/meeting-transcript-admission";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { hostedMonthlyWindow } from "../product-entitlement/hosted-cycle";
import { STREAM_SAMPLE_RATE } from "./transcribe-providers";
import type { TranscriptionQuotaMetrics } from "./transcription-quota-metrics";

type QuotaSource = {
  subscription: RecordId; seat_quantity: number; start?: DateTime; end?: DateTime;
  grace_until?: DateTime; grace_deadline?: DateTime; effective_until: DateTime; hours: number;
};
type Credit = { id: RecordId; samples: number; cap: number; localKey: string };
export type TranscriptionFrameAdmission = { ok: true; consume: () => boolean }
  | { ok: false; reason: TranscriptAdmissionReason };
const rejectFrame = (reason: TranscriptAdmissionReason): TranscriptionFrameAdmission => ({ ok: false, reason });

/** The global counter includes reservations. Only label them occupied when we can
 * prove enough credit is still held by another live connection in this process.
 * Consumption only reduces an entry. A new grant or a release changes its revision. */
class LocalReservations {
  private readonly credits = new Map<string, { outstanding: number; revision: symbol }>();

  static key(id: RecordId, cap: number) { return JSON.stringify([String(id), cap]); }

  inspect(key: string) { return this.credits.get(key); }

  update(credit: Credit, delta: number, ownershipChanged: boolean) {
    if (!delta) return;
    const key = credit.localKey;
    const current = this.credits.get(key);
    const next = (current?.outstanding ?? 0) + delta;
    if (next <= 0) this.credits.delete(key);
    else if (!current || ownershipChanged) this.credits.set(key, { outstanding: next, revision: Symbol() });
    else current.outstanding = next;
  }
}
const grantSize = 5 * STREAM_SAMPLE_RATE;
const samplesPerHour = 3600 * STREAM_SAMPLE_RATE;
type QuotaSession = Pick<SurrealSession, "query">;
type Quota = { kind: "legacy"; validUntil?: number }
  | { kind: "disabled"; reason: "not-entitled" | "trial-ended" }
  | { kind: "metered"; id: RecordId; cap: number; validUntil: number };
const notEntitled = { kind: "disabled", reason: "not-entitled" } as const;
type QuotaSessionFactory = () => Promise<QuotaSession>;
const quotaSystem = () => getRootDatabaseSession("_system");
const nowDate = () => new Date();

// SpeechGate 默认每 100ms 发帧。许可按回源开始时间计龄，保留余量给后续派发。
const maximumAgeMs = 80;
const frameSamples = STREAM_SAMPLE_RATE / 10;
const batchDelayMs = 4;
const maximumBatch = 128;
const maximumChecksPerFrame = 4;
const maximumCachedWorkspaces = 1_024;
let revision = Symbol();

/** 订阅变动提交后，立即使同进程的旧许可及仍在路上的读回失效。 */
export function invalidateHostedTranscriptionQuotas(): void {
  revision = Symbol();
}

function quotaFromSource(workspace: string, now: Date, source: QuotaSource | undefined, previouslyHosted: boolean, trialEnd?: DateTime): Quota {
  if (!source) {
    if (previouslyHosted) return notEntitled;
    if (!trialEnd) return { kind: "legacy" };
    const validUntil = trialEnd.toDate().getTime();
    return validUntil > now.getTime() ? { kind: "legacy", validUntil } : { kind: "disabled", reason: "trial-ended" };
  }
  if (!source.start || !source.end) return notEntitled;
  const window = hostedMonthlyWindow(source.start.toString(), source.end.toString(), now, source.grace_until?.toDate());
  if (!window) return notEntitled;
  const validUntil = Math.min(Date.parse(window.until), source.effective_until.toDate().getTime(),
    source.grace_deadline?.toDate().getTime() ?? Infinity);
  const cap = source.hours * source.seat_quantity * samplesPerHour;
  if (!(validUntil > now.getTime()) || !Number.isSafeInteger(cap) || cap <= 0) return notEntitled;
  return {
    kind: "metered",
    id: new RecordId("hosted_transcription_usage", [workspace, String(source.subscription), window.from]),
    cap, validUntil,
  };
}

async function currentQuotas(db: QuotaSession, workspaces: readonly string[], now: Date) {
  const [, , , , snapshot] = await db.query<[undefined, undefined, undefined, undefined, {
    targets: { id: RecordId; db_name: string; slug: string; provisioning_operation?: string }[];
    sources: (QuotaSource & { workspace: RecordId })[];
    history: RecordId[];
    trials: { id: RecordId; slug: string; ends_at: DateTime }[];
  }]>(`
    LET $targets = SELECT id, db_name, slug, provisioning_operation FROM workspace WHERE db_name INSIDE $workspaces AND status = "active";
    LET $sources = SELECT workspace, subscription, seat_quantity, subscription.current_period_start AS start,
      subscription.current_period_end AS end, effective_until,
      IF subscription.status = "past_due" { effective_until } ELSE { NONE } AS grace_until,
      IF subscription.status = "past_due" { subscription.grace_until } ELSE { NONE } AS grace_deadline,
      (product_plan_revision.feature_template.features[WHERE feature_key = "meeting_transcription_hours" AND enabled])[0].limit_value AS hours
      FROM quota_subscription_item WHERE active_workspace INSIDE $targets.id
        AND effective_from <= $now AND effective_until > $now AND (
          subscription.status = "active" OR (subscription.status = "past_due" AND subscription.grace_until > $now)
        )
        AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"];
    LET $inactive = array::difference($targets.id, $sources.workspace);
    LET $trialSlugs = $targets[WHERE id INSIDE $inactive
      AND string::starts_with(provisioning_operation ?? "", "pro_trial_claim:")].slug;
    RETURN { targets: $targets, sources: $sources, history: IF $inactive.len() = 0 { [] } ELSE {
      SELECT VALUE workspace FROM quota_subscription_item WHERE workspace INSIDE $inactive
        AND fn::is_hosted_workspace_item(id) GROUP BY workspace
    }, trials: IF $trialSlugs.len() = 0 { [] } ELSE {
      SELECT id, slug, ends_at FROM pro_trial_claim WHERE slug INSIDE $trialSlugs AND state = "active"
    } };
  `, { workspaces, now: new DateTime(now.toISOString()) }).collect();
  const sources = new Map(snapshot.sources.map(source => [String(source.workspace), source]));
  const history = new Set(snapshot.history.map(String));
  const trials = new Map(snapshot.trials.map(trial => [trial.slug, trial]));
  return new Map(snapshot.targets.map(({ id, db_name, slug, provisioning_operation }) => {
    const key = String(id);
    const trial = trials.get(slug);
    // Do not bind a former workspace's claim by slug or infer expiry from test-kit TTL.
    const trialEnd = trial && provisioning_operation === String(trial.id) ? trial.ends_at : undefined;
    return [db_name, quotaFromSource(db_name, now, sources.get(key), history.has(key), trialEnd)];
  }));
}

type FrameCheck = { db: QuotaSession; quota: Quota; revision: symbol; deadline: number };
type FrameRequest = { resolve: (check: FrameCheck) => void; reject: (error: unknown) => void };

class TranscriptionFrameChecks {
  private readonly reuse = new Map<string, FrameCheck>();
  private readonly checking = new Set<string>();
  private pending = new Map<string, FrameRequest>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingSince = 0;
  private loading = false;

  constructor(
    private readonly system: QuotaSessionFactory,
    private readonly now: () => Date,
    private readonly ticks: () => number,
    private readonly metrics?: TranscriptionQuotaMetrics,
  ) {}

  isCurrent(check: FrameCheck): boolean {
    return check.revision === revision && this.ticks() < check.deadline
      && (check.quota.kind === "disabled" || check.quota.validUntil === undefined || this.now().getTime() < check.quota.validUntil);
  }

  async read(workspace: string, samples: number): Promise<FrameCheck> {
    const cached = this.reuse.get(workspace);
    this.reuse.delete(workspace);
    // 一次读回至多再授权一个正常大小的帧，包括同工作区跨连接的突发。
    if (samples <= frameSamples && cached && this.isCurrent(cached)) {
      this.metrics?.recordLookup(true);
      return cached;
    }
    this.metrics?.recordLookup(false);
    if (this.checking.has(workspace)) return (await this.load([workspace]))(workspace);
    const request = Promise.withResolvers<FrameCheck>();
    this.checking.add(workspace);
    if (!this.pending.size) this.pendingSince = this.ticks();
    this.pending.set(workspace, request);
    this.schedule();
    return request.promise;
  }

  private async load(workspaces: readonly string[]) {
    const db = await this.system();
    const observedRevision = revision;
    const deadline = this.ticks() + maximumAgeMs;
    const quotas = await currentQuotas(db, workspaces, this.now());
    return (workspace: string): FrameCheck => ({
      db, quota: quotas.get(workspace) ?? notEntitled, revision: observedRevision, deadline,
    });
  }

  private schedule() {
    if (this.loading || !this.pending.size) return;
    const wait = batchDelayMs - (this.ticks() - this.pendingSince);
    if (wait <= 0 || this.pending.size >= maximumBatch) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), wait);
  }

  private async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.loading = true;
    const batch = new Map([...this.pending].slice(0, maximumBatch));
    for (const workspace of batch.keys()) this.pending.delete(workspace);
    try {
      const result = await this.load([...batch.keys()]);
      for (const [workspace, request] of batch) {
        const check = result(workspace);
        if (check.quota?.kind === "metered" && this.isCurrent(check)) {
          if (this.reuse.size >= maximumCachedWorkspaces) this.reuse.clear();
          this.reuse.set(workspace, check);
        }
        request.resolve(check);
      }
    } catch (error) {
      for (const request of batch.values()) request.reject(error);
    } finally {
      for (const workspace of batch.keys()) this.checking.delete(workspace);
      this.loading = false;
      this.schedule();
    }
  }
}

export function createHostedTranscriptionQuotaFactory({
  system = quotaSystem, now = nowDate, ticks = () => performance.now(), metrics,
}: { system?: QuotaSessionFactory; now?: () => Date; ticks?: () => number; metrics?: TranscriptionQuotaMetrics } = {}) {
  const checks = new TranscriptionFrameChecks(system, now, ticks, metrics);
  const reservations = new LocalReservations();
  return (workspace: string) => new HostedTranscriptionQuota(workspace, system, now, checks, metrics, reservations);
}

export async function readHostedTranscriptionUsage(db: QuotaSession, workspace: string, now: Date) {
  const quota = (await currentQuotas(db, [workspace], now)).get(workspace);
  if (quota?.kind === "legacy") return null;
  // 非 metered（retention/无权益）不是「额度用完」： exhausted 保留 true 兼容旧客户端，
  // 新客户端以 unentitled 为准显示「权益不含转录」而非「已用完」（2026-12-15 演练修复清单③）。
  if (quota?.kind !== "metered") return { usedHours: 0, totalHours: 0, exhausted: true, unentitled: true };
  const [samples] = await db.query<[number | undefined]>(
    "SELECT VALUE samples FROM ONLY $id;", { id: quota.id },
  ).collect();
  const used = samples ?? 0;
  return { usedHours: used / samplesPerHour, totalHours: quota.cap / samplesPerHour, exhausted: used >= quota.cap };
}

export class HostedTranscriptionQuota {
  private credit?: Credit;
  private hostedHistory = false;
  private closed = false;

  constructor(
    private readonly workspace: string,
    private readonly system: QuotaSessionFactory = quotaSystem,
    private readonly now = nowDate,
    private readonly checks?: TranscriptionFrameChecks,
    private readonly metrics?: TranscriptionQuotaMetrics,
    private readonly reservations = new LocalReservations(),
  ) {}

  async take(samples: number): Promise<boolean> {
    const admission = await this.prepareFrame(samples);
    return admission.ok && admission.consume();
  }

  async prepareFrame(samples: number): Promise<TranscriptionFrameAdmission> {
    if (!this.metrics) return this.preparePermit(samples);
    const started = performance.now();
    try {
      return await this.preparePermit(samples);
    } finally {
      this.metrics.recordCheck(performance.now() - started);
    }
  }

  /** 在转发 PCM 的同一同步段内消费许可，避免排队或异步预留延长旧许可。 */
  private async preparePermit(samples: number): Promise<TranscriptionFrameAdmission> {
    if (this.closed || !Number.isSafeInteger(samples) || samples <= 0 || samples > STREAM_SAMPLE_RATE) return rejectFrame("service-error");
    for (let attempt = 0; attempt < maximumChecksPerFrame && !this.closed; attempt++) {
      const { db, quota, check } = await this.read(samples);
      const current = () => !this.closed && (check ? this.checks!.isCurrent(check)
        : quota.kind === "disabled" || quota.validUntil === undefined || this.now().getTime() < quota.validUntil);
      this.hostedHistory ||= quota.kind === "metered" || (quota.kind === "disabled" && quota.reason === "not-entitled");
      if (!current()) continue;
      if (this.credit && (quota?.kind !== "metered" || String(this.credit.id) !== String(quota.id)
        || this.credit.cap !== quota.cap || this.credit.samples < samples)) await this.release();
      if (!current()) continue;
      if (quota.kind === "legacy") return this.hostedHistory ? rejectFrame("not-entitled") : { ok: true, consume: current };
      if (quota.kind === "disabled") return rejectFrame(quota.reason);
      const shortage = this.credit ? undefined : await this.reserve(db, quota, samples);
      // close() may have happened while the reserve transaction was in flight.
      if (this.closed) break;
      if (!current()) continue;
      const credit = this.credit;
      if (!credit) return rejectFrame(shortage ?? "service-error");
      let used = false;
      return { ok: true, consume: () => {
        if (used || !current() || this.credit !== credit || credit.samples < samples) return false;
        used = true;
        credit.samples -= samples;
        this.reservations.update(credit, -samples, false);
        return true;
      } };
    }
    await this.release();
    return rejectFrame("service-error");
  }

  private async read(samples: number): Promise<{ db: QuotaSession; quota: Quota; check?: FrameCheck }> {
    if (this.checks) {
      const check = await this.checks.read(this.workspace, samples);
      return { db: check.db, quota: check.quota, check };
    }
    const db = await this.system();
    const quota = (await currentQuotas(db, [this.workspace], this.now())).get(this.workspace) ?? notEntitled;
    return { db, quota };
  }

  private async reserve(db: QuotaSession, { id, cap }: Extract<Quota, { kind: "metered" }>, samples: number) {
    if (cap < samples) return "monthly-limit";
    const localKey = LocalReservations.key(id, cap);
    const before = this.reservations.inspect(localKey)?.revision;
    const rows = await db.query<({ taken: number; remaining: number } | undefined)[]>(`
        BEGIN TRANSACTION;
        LET $used = (SELECT VALUE samples FROM ONLY $id) ?? 0;
        LET $remaining = $cap - $used;
        LET $taken = IF $remaining >= $samples {
          LET $reserved = math::min([$remaining, $grantSize]);
          UPSERT $id SET samples = $used + $reserved RETURN NONE;
          $reserved;
        } ELSE { 0 };
        RETURN { taken: $taken, remaining: $remaining };
        COMMIT TRANSACTION;
      `, { id, cap, samples, grantSize }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
    const receipt = rows.find(row => row != null);
    if (receipt?.taken === 0 && Number.isSafeInteger(receipt.remaining) && receipt.remaining < samples) {
      const after = this.reservations.inspect(localKey);
      return before && after?.revision === before && after.outstanding >= samples - receipt.remaining
        ? "occupied" : "monthly-limit";
    }
    const reserved = receipt?.taken;
    if (reserved === undefined || !Number.isSafeInteger(reserved) || reserved < samples || reserved > grantSize) {
      throw new Error("转录额度预留结果无效");
    }
    this.credit = { id, samples: reserved, cap, localKey };
    this.reservations.update(this.credit, reserved, true);
  }

  async close() {
    this.closed = true;
    await this.release();
  }

  private async release() {
    const credit = this.credit;
    this.credit = undefined;
    if (!credit?.samples) return;
    this.reservations.update(credit, -credit.samples, true);
    const db = await this.system();
    await db.query("UPDATE $id SET samples -= $samples WHERE samples >= $samples RETURN NONE;", {
      id: credit.id, samples: credit.samples,
    }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
  }
}
