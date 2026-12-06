import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { hostedMonthlyWindow } from "../product-entitlement/hosted-cycle";
import { STREAM_SAMPLE_RATE } from "./transcribe-providers";

type QuotaSource = { subscription: RecordId; seat_quantity: number; start: DateTime; end: DateTime; effective_until: DateTime; hours: number };
type Credit = { id: RecordId; samples: number; expiresAt: number };
const grantSize = 5 * STREAM_SAMPLE_RATE;

export class HostedTranscriptionQuota {
  private credit?: Credit;
  private noHostedSourceUntil = 0;
  private closed = false;

  constructor(
    private readonly workspace: string,
    private readonly system: () => Promise<Pick<SurrealSession, "query">> = () => getRootDatabaseSession("_system"),
    private readonly now = () => new Date(),
  ) {}

  async take(samples: number): Promise<boolean> {
    if (this.closed || !Number.isSafeInteger(samples) || samples <= 0 || samples > STREAM_SAMPLE_RATE) return false;
    const now = this.now();
    if (now.getTime() < this.noHostedSourceUntil) return true;
    if (this.credit && (this.credit.expiresAt <= now.getTime() || this.credit.samples < samples)) await this.release();
    if (!this.credit) {
      const db = await this.system();
      const [, source] = await db.query<[undefined, QuotaSource | undefined]>(`
        LET $target = SELECT VALUE id FROM ONLY workspace WHERE db_name = $workspace LIMIT 1;
        SELECT subscription, seat_quantity, subscription.current_period_start AS start,
          subscription.current_period_end AS end, effective_until,
          (product_plan_revision.feature_template.features[WHERE feature_key = "meeting_transcription_hours" AND enabled])[0].limit_value AS hours
        FROM ONLY quota_subscription_item WHERE active_workspace = $target AND $target != NONE
          AND effective_from <= $now AND effective_until > $now AND subscription.status = "active"
          AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"] LIMIT 1;
      `, { workspace: this.workspace, now: new DateTime(now.toISOString()) }).collect();
      if (!source) {
        this.noHostedSourceUntil = now.getTime() + 60_000;
        return !this.closed;
      }
      const window = hostedMonthlyWindow(source.start.toString(), source.end.toString(), now);
      const cap = source.hours * source.seat_quantity * 3600 * STREAM_SAMPLE_RATE;
      if (!window || !Number.isSafeInteger(cap) || cap <= 0) throw new Error("转录额度来源无效");
      if (cap < samples) return false;
      const id = new RecordId("hosted_transcription_usage", [this.workspace, String(source.subscription), window.from]);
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
      this.credit = { id, samples: reserved, expiresAt: Math.min(Date.parse(window.until), source.effective_until.toDate().getTime()) };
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
