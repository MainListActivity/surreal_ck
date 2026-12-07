import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { hostedMonthlyWindow } from "../product-entitlement/hosted-cycle";
import { STREAM_SAMPLE_RATE } from "./transcribe-providers";

type QuotaSource = {
  subscription: RecordId; seat_quantity: number; start?: DateTime; end?: DateTime;
  grace_until?: DateTime; effective_until: DateTime; hours: number;
};
type Credit = { id: RecordId; samples: number; cap: number };
const grantSize = 5 * STREAM_SAMPLE_RATE;
const samplesPerHour = 3600 * STREAM_SAMPLE_RATE;
type QuotaSession = Pick<SurrealSession, "query">;

export class TranscriptionQuotaLookupError extends Error {
  constructor(readonly allowLegacy: boolean, cause: unknown) {
    super("转录额度查询失败", { cause });
  }
}

async function currentQuota(db: QuotaSession, workspace: string, now: Date) {
  const [, source, previouslyHosted] = await db.query<[undefined, QuotaSource | undefined, boolean]>(`
    LET $target = SELECT VALUE id FROM ONLY workspace WHERE db_name = $workspace LIMIT 1;
    SELECT subscription, seat_quantity, subscription.current_period_start AS start,
      subscription.current_period_end AS end, effective_until,
      IF subscription.status = "past_due" { effective_until } ELSE { NONE } AS grace_until,
      (product_plan_revision.feature_template.features[WHERE feature_key = "meeting_transcription_hours" AND enabled])[0].limit_value AS hours
    FROM ONLY quota_subscription_item WHERE active_workspace = $target AND $target != NONE
      AND effective_from <= $now AND effective_until > $now AND (
        subscription.status = "active" OR (subscription.status = "past_due" AND subscription.grace_until > $now)
      )
      AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"] LIMIT 1;
    RETURN $target != NONE AND (SELECT VALUE id FROM ONLY quota_subscription_item
      WHERE workspace = $target AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"] LIMIT 1) != NONE;
  `, { workspace, now: new DateTime(now.toISOString()) }).collect();
  if (!source) return previouslyHosted ? { kind: "disabled" } as const : null;
  if (!source.start || !source.end) return { kind: "disabled" } as const;
  const window = hostedMonthlyWindow(source.start.toString(), source.end.toString(), now, source.grace_until?.toDate());
  if (!window || Date.parse(window.until) <= now.getTime()) return { kind: "disabled" } as const;
  const cap = source.hours * source.seat_quantity * samplesPerHour;
  if (!Number.isSafeInteger(cap) || cap <= 0) return { kind: "disabled" } as const;
  return {
    kind: "metered" as const,
    id: new RecordId("hosted_transcription_usage", [workspace, String(source.subscription), window.from]),
    cap,
  };
}

export async function readHostedTranscriptionUsage(db: QuotaSession, workspace: string, now: Date) {
  const quota = await currentQuota(db, workspace, now);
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
    private readonly system: () => Promise<QuotaSession> = () => getRootDatabaseSession("_system"),
    private readonly now = () => new Date(),
  ) {}

  async take(samples: number): Promise<boolean> {
    if (this.closed || !Number.isSafeInteger(samples) || samples <= 0 || samples > STREAM_SAMPLE_RATE) return false;
    const now = this.now();
    let db: QuotaSession;
    let quota: Awaited<ReturnType<typeof currentQuota>>;
    try {
      db = await this.system();
      quota = await currentQuota(db, this.workspace, now);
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
    this.hostedHistory ||= quota !== null;
    if (this.credit && (quota?.kind !== "metered" || String(this.credit.id) !== String(quota.id) ||
      this.credit.cap !== quota.cap || this.credit.samples < samples)) await this.release();
    if (this.closed) return false;
    if (!quota) return !this.hostedHistory;
    if (quota.kind === "disabled") return false;
    if (!this.credit) {
      const { id, cap } = quota;
      if (cap < samples) return false;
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
      if (reserved === 0) return false;
      if (reserved === undefined || !Number.isSafeInteger(reserved) || reserved < samples) {
        throw new Error("转录额度预留结果无效");
      }
      this.credit = { id, samples: reserved, cap };
      if (this.closed) {
        await this.release();
        return false;
      }
    }
    this.credit.samples -= samples;
    return true;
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
