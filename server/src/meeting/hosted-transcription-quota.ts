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
type Credit = { id: RecordId; samples: number; cap: number };
const grantSize = 5 * STREAM_SAMPLE_RATE;
const samplesPerHour = 3600 * STREAM_SAMPLE_RATE;
type QuotaSession = Pick<SurrealSession, "query">;
type Quota = null | { kind: "disabled" } | { kind: "metered"; id: RecordId; cap: number; validUntil: number };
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

export class TranscriptionQuotaLookupError extends Error {
  constructor(readonly allowLegacy: boolean, cause: unknown) {
    super("转录额度查询失败", { cause });
  }
}

function quotaFromSource(workspace: string, now: Date, source: QuotaSource | undefined, previouslyHosted: boolean): Quota {
  if (!source) return previouslyHosted ? { kind: "disabled" } : null;
  if (!source.start || !source.end) return { kind: "disabled" };
  const window = hostedMonthlyWindow(source.start.toString(), source.end.toString(), now, source.grace_until?.toDate());
  if (!window) return { kind: "disabled" };
  const validUntil = Math.min(Date.parse(window.until), source.effective_until.toDate().getTime(),
    source.grace_deadline?.toDate().getTime() ?? Infinity);
  const cap = source.hours * source.seat_quantity * samplesPerHour;
  if (!(validUntil > now.getTime()) || !Number.isSafeInteger(cap) || cap <= 0) return { kind: "disabled" };
  return {
    kind: "metered",
    id: new RecordId("hosted_transcription_usage", [workspace, String(source.subscription), window.from]),
    cap, validUntil,
  };
}

async function currentQuotas(db: QuotaSession, workspaces: readonly string[], now: Date) {
  const [, , , snapshot] = await db.query<[undefined, undefined, undefined, {
    targets: { id: RecordId; db_name: string }[]; sources: (QuotaSource & { workspace: RecordId })[]; history: RecordId[];
  }]>(`
    LET $targets = SELECT id, db_name FROM workspace WHERE db_name INSIDE $workspaces;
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
    RETURN { targets: $targets, sources: $sources, history: IF $inactive.len() = 0 { [] } ELSE {
      SELECT VALUE workspace FROM quota_subscription_item WHERE workspace INSIDE $inactive
        AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"] GROUP BY workspace
    } };
  `, { workspaces, now: new DateTime(now.toISOString()) }).collect();
  const sources = new Map(snapshot.sources.map(source => [String(source.workspace), source]));
  const history = new Set(snapshot.history.map(String));
  return new Map(snapshot.targets.map(({ id, db_name }) => {
    const key = String(id);
    return [db_name, quotaFromSource(db_name, now, sources.get(key), history.has(key))];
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
      && (check.quota?.kind !== "metered" || this.now().getTime() < check.quota.validUntil);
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
    return (workspace: string): FrameCheck => ({ db, quota: quotas.get(workspace) ?? null, revision: observedRevision, deadline });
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
  return (workspace: string) => new HostedTranscriptionQuota(workspace, system, now, checks, metrics);
}

export async function readHostedTranscriptionUsage(db: QuotaSession, workspace: string, now: Date) {
  const quota = (await currentQuotas(db, [workspace], now)).get(workspace);
  if (!quota) return null;
  if (quota.kind === "disabled") return { usedHours: 0, totalHours: 0, exhausted: true };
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
  ) {}

  async take(samples: number): Promise<boolean> {
    return (await this.prepareFrame(samples))?.() ?? false;
  }

  async prepareFrame(samples: number): Promise<(() => boolean) | undefined> {
    if (!this.metrics) return this.preparePermit(samples);
    const started = performance.now();
    try {
      return await this.preparePermit(samples);
    } finally {
      this.metrics.recordCheck(performance.now() - started);
    }
  }

  /** 在转发 PCM 的同一同步段内消费许可，避免排队或异步预留延长旧许可。 */
  private async preparePermit(samples: number): Promise<(() => boolean) | undefined> {
    if (this.closed || !Number.isSafeInteger(samples) || samples <= 0 || samples > STREAM_SAMPLE_RATE) return;
    for (let attempt = 0; attempt < maximumChecksPerFrame && !this.closed; attempt++) {
      const { db, quota, check } = await this.read(samples);
      const current = () => !this.closed && (!check || this.checks!.isCurrent(check));
      this.hostedHistory ||= quota !== null;
      if (!current()) continue;
      if (this.credit && (quota?.kind !== "metered" || String(this.credit.id) !== String(quota.id)
        || this.credit.cap !== quota.cap || this.credit.samples < samples)) await this.release();
      if (!current()) continue;
      if (!quota) return this.hostedHistory ? undefined : current;
      if (quota.kind === "disabled") return;
      if (!this.credit) await this.reserve(db, quota, samples);
      if (this.closed) break;
      if (!current()) continue;
      const credit = this.credit;
      if (!credit) return;
      let used = false;
      return () => {
        if (used || !current() || this.credit !== credit || credit.samples < samples) return false;
        used = true;
        credit.samples -= samples;
        return true;
      };
    }
    await this.release();
  }

  private async read(samples: number): Promise<{ db: QuotaSession; quota: Quota; check?: FrameCheck }> {
    try {
      if (this.checks) {
        const check = await this.checks.read(this.workspace, samples);
        return { db: check.db, quota: check.quota, check };
      }
      const db = await this.system();
      const quota = (await currentQuotas(db, [this.workspace], this.now())).get(this.workspace) ?? null;
      return { db, quota };
    } catch (cause) {
      let allowLegacy = false;
      if (!this.hostedHistory) {
        try {
          const [, history] = await (await this.system()).query<[undefined, boolean | undefined]>(`
            LET $target = SELECT VALUE id FROM ONLY workspace WHERE db_name = $workspace LIMIT 1;
            RETURN IF $target != NONE {
              (SELECT VALUE id FROM ONLY quota_subscription_item WHERE workspace = $target
                AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"] LIMIT 1) != NONE
            } ELSE { NONE };
          `, { workspace: this.workspace }).collect();
          this.hostedHistory = history === true;
          allowLegacy = history === false;
        } catch {
          // 未确认历史，不走旧路径。
        }
      }
      throw new TranscriptionQuotaLookupError(allowLegacy, cause);
    }
  }

  private async reserve(db: QuotaSession, { id, cap }: Extract<Quota, { kind: "metered" }>, samples: number) {
    if (cap < samples) return;
    const rows = await db.query<(number | undefined)[]>(`
        BEGIN TRANSACTION;
        LET $used = (SELECT VALUE samples FROM ONLY $id) ?? 0;
        LET $remaining = $cap - $used;
        LET $taken = IF $remaining >= $samples {
          LET $reserved = math::min([$remaining, $grantSize]);
          UPSERT $id SET samples = $used + $reserved RETURN NONE;
          $reserved;
        } ELSE { 0 };
        RETURN $taken;
        COMMIT TRANSACTION;
      `, { id, cap, samples, grantSize }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
    const reserved = rows.find((row) => typeof row === "number");
    if (reserved === 0) return;
    if (reserved === undefined || !Number.isSafeInteger(reserved) || reserved < samples) {
      throw new Error("转录额度预留结果无效");
    }
    this.credit = { id, samples: reserved, cap };
  }

  async close() {
    this.closed = true;
    await this.release();
  }

  private async release() {
    const credit = this.credit;
    this.credit = undefined;
    if (!credit?.samples) return;
    const db = await this.system();
    await db.query("UPDATE $id SET samples -= $samples WHERE samples >= $samples RETURN NONE;", {
      id: credit.id, samples: credit.samples,
    }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
  }
}
