import type { DateTime, RecordId, SurrealSession } from "surrealdb";
import { formatClaimPortalTime, publicClaimStage } from "@surreal-ck/shared/claims-portal";
import { roundCents } from "@surreal-ck/shared/claims-interest";
import {
  OBSERVER_CLAIM_TYPES, OBSERVER_METRIC_VERSION, observerCommonSnapshot, observerCourtSnapshot,
  type ObserverCommonSnapshot, type ObserverPublishResult, type ObserverRole, type ObserverSnapshot,
} from "@surreal-ck/shared/observer-portal";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { toIsoDateTimeString } from "../db/surreal-values";
import { HttpError } from "../http-error";
import { generateToken, signPayload } from "../secure-token";

type DecisionRow = { confirmed_principal: number; confirmed_interest: number; confirmed_penalty: number };
type SubmissionRow = {
  roster_id: RecordId<"creditor_roster">;
  status: string;
  portal_stage?: string;
  submitted_at: DateTime;
  natures?: string[];
  principal?: number;
  fixed_interest?: number;
  penalty?: number;
  decision?: DecisionRow;
};

type Evidence = { subject: string; group: string; amounts: string[] };
type StoredPublication = {
  revision: number;
  body?: ObserverCommonSnapshot;
  protection_key?: string;
  evidence?: Evidence[];
};
type SnapshotDb = Pick<SurrealSession, "query">;
const MIN_GROUP = 3;
const claimTypes = new Set<string>(OBSERVER_CLAIM_TYPES);

const EMPTY: ObserverCommonSnapshot = {
  generated_at: null,
  metric_version: null,
  submitted_count: null,
  reviewed_count: null,
  stage_counts: null,
  declared_total: null,
  confirmed_total: null,
  claim_type_distribution: null,
  weekly_progress: null,
};

export function projectObserverSnapshot(role: ObserverRole, stored: unknown): ObserverSnapshot {
  const common = observerCommonSnapshot.parse(stored ?? EMPTY);
  return role !== "court" ? common : observerCourtSnapshot.parse({
    ...common,
    // 06 的截止规则尚未确认，公开快照从不读取异议明细。
    open_objection_count: null,
    oldest_objection_wait_days_band: null,
  });
}

type Contributor = {
  subject: string;
  reviewed: boolean;
  stage: string;
  type: string;
  week: string;
  declared: number | null;
  confirmed: number | null;
};

function localWeek(submittedAt: string): string {
  const day = new Date(`${formatClaimPortalTime(submittedAt).slice(0, 10)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
}

function cents(amount: number): number | null {
  const value = Math.round(roundCents(amount) * 100);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function contributors(rows: readonly SubmissionRow[], key: string): Contributor[] {
  const subjects = new Map<string, Contributor>();
  for (const row of rows) {
    const subject = signPayload(`subject:${row.roster_id}`, key);
    if (subjects.has(subject)) continue;
    const submitted = toIsoDateTimeString(row.submitted_at);
    if (!submitted) throw new Error("Invalid observer submission date");
    const natures = new Set((row.natures ?? []).map((nature) => claimTypes.has(nature) ? nature : "other"));
    const stage = publicClaimStage(row.portal_stage, row.status) ?? "submitted";
    const decision = row.decision;
    subjects.set(subject, {
      subject,
      reviewed: !!decision,
      // 异议处理与诉讼阶段仍计入已经发布结论的阶段。
      stage: stage === "objected" || stage === "litigation_pending" ? "decision_published" : stage,
      type: natures.size > 1 ? "mixed" : [...natures][0] ?? "ordinary",
      week: localWeek(submitted),
      declared: cents((row.principal ?? 0) + (row.fixed_interest ?? 0) + (row.penalty ?? 0)),
      confirmed: decision
        ? cents(decision.confirmed_principal + decision.confirmed_interest + decision.confirmed_penalty)
        : 0,
    });
  }
  return [...subjects.values()];
}

type Metric = Exclude<keyof ObserverCommonSnapshot, "generated_at" | "metric_version">;
type Measurement = { field: Metric; value: unknown; signals: ReadonlyMap<string, string | number> };

function count(field: Metric, people: readonly Contributor[]): Measurement {
  const value = people.length >= MIN_GROUP ? people.length : null;
  return { field, value, signals: new Map(people.map(({ subject }) => [subject, "count"])) };
}

function distribution(
  field: "stage_counts" | "claim_type_distribution" | "weekly_progress",
  people: readonly Contributor[],
  by: "stage" | "type" | "week",
): Measurement {
  const sizes = new Map<string, number>();
  for (const person of people) sizes.set(person[by], (sizes.get(person[by]) ?? 0) + 1);

  const signals = new Map<string, string>();
  const merged = new Map<string, number>();
  for (const person of people) {
    const group = (sizes.get(person[by]) ?? 0) < MIN_GROUP ? "other" : person[by];
    signals.set(person.subject, group);
    merged.set(group, (merged.get(group) ?? 0) + 1);
  }
  if (!merged.size || [...merged.values()].some((size) => size < MIN_GROUP)) return { field, value: null, signals };
  const value = [...merged].sort(([a], [b]) => a.localeCompare(b)).map(([group, size]) =>
    field === "weekly_progress" ? { week_start: group, count: size } : { group, count: size });
  return { field, value, signals };
}

function money(field: "declared_total" | "confirmed_total", people: readonly Contributor[], by: "declared" | "confirmed"): Measurement {
  const signals = new Map<string, number>();
  let total = 0;
  let valid = true;
  for (const person of people) {
    const amount = person[by];
    if (amount === null) valid = false;
    if (amount) {
      total += amount;
      signals.set(person.subject, amount);
    }
  }
  const value = valid && signals.size >= MIN_GROUP && Number.isSafeInteger(total) ? total / 100 : null;
  return { field, value, signals };
}

/**
 * 每次发布细分历次可见贡献的等价组。已发布的总数、分类和周次可以相减，
 * 因此检查的是联合分组，包含不再贡献的债权人。金额用同一人历次非零值的
 * 相等关系标记，既能识别单笔改动与改回原值，也能检查两项金额差的变化。
 */
function refineEvidence(previous: readonly Evidence[], measures: readonly Measurement[], key: string): Evidence[] | null {
  const history = new Map(previous.map((entry) => [entry.subject, entry]));
  const subjects = new Set(history.keys());
  for (const measure of measures) for (const subject of measure.signals.keys()) subjects.add(subject);
  const declared = measures.find(({ field }) => field === "declared_total");
  const confirmed = measures.find(({ field }) => field === "confirmed_total");

  const groups = new Map<string, number>();
  const evidence: Evidence[] = [];
  for (const subject of subjects) {
    const prior = history.get(subject);
    const amounts = [...prior?.amounts ?? []];
    function amountClass(value: number): number | null {
      if (!value) return null;
      const fingerprint = signPayload(JSON.stringify([subject, value]), key);
      const index = amounts.indexOf(fingerprint);
      return index >= 0 ? index : amounts.push(fingerprint) - 1;
    }
    const signals = measures.map(({ signals }) => {
      const value = signals.get(subject);
      return typeof value === "number" ? amountClass(value) : value ?? null;
    });
    if (declared && confirmed) {
      signals.push(amountClass(Number(declared.signals.get(subject) ?? 0) - Number(confirmed.signals.get(subject) ?? 0)));
    }
    if (!prior && signals.every((signal) => signal === null)) continue;
    const group = signPayload(JSON.stringify([prior?.group ?? null, signals]), key);
    groups.set(group, (groups.get(group) ?? 0) + 1);
    evidence.push({ subject, group, amounts });
  }
  return [...groups.values()].some((size) => size < MIN_GROUP) ? null : evidence;
}

type Prepared = { status: "held" | "unchanged" } | { status: "published"; body: ObserverCommonSnapshot; evidence: Evidence[] };

function prepareSnapshot(rows: readonly SubmissionRow[], prior: StoredPublication, key: string, now: number): Prepared {
  const people = contributors(rows, key);
  const metrics = [
    count("submitted_count", people),
    count("reviewed_count", people.filter(({ reviewed }) => reviewed)),
    distribution("stage_counts", people, "stage"),
    money("declared_total", people, "declared"),
    money("confirmed_total", people, "confirmed"),
    distribution("claim_type_distribution", people, "type"),
    distribution("weekly_progress", people, "week"),
  ];
  const released = metrics.filter(({ field }) => prior.body?.[field] != null);
  const earlier = prior.evidence ?? [];
  if (released.some(({ value }) => value === null)) return { status: "held" };
  let evidence = refineEvidence(earlier, released, key);
  if (!evidence) return { status: "held" };

  for (const metric of metrics) {
    if (metric.value === null || released.includes(metric)) continue;
    const next = refineEvidence(earlier, [...released, metric], key);
    if (!next) continue;
    released.push(metric);
    evidence = next;
  }
  const values = { ...EMPTY, ...Object.fromEntries(released.map(({ field, value }) => [field, value])) };
  if (prior.body && metrics.every(({ field }) => JSON.stringify(prior.body?.[field]) === JSON.stringify(values[field]))) {
    return { status: "unchanged" };
  }
  return {
    status: "published",
    body: observerCommonSnapshot.parse({ ...values, generated_at: new Date(now).toISOString(), metric_version: OBSERVER_METRIC_VERSION }),
    evidence,
  };
}

/** 只接受本案管理人的 caller session。外部读路径只读已发布行。 */
export async function publishObserverSnapshot(db: SnapshotDb, now = Date.now): Promise<ObserverPublishResult> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const [prior, rows] = await db.query<[StoredPublication | undefined, SubmissionRow[]]>(`
      SELECT revision, body, protection_key, evidence FROM ONLY observer_snapshot:published;
      SELECT id, roster_id, status, portal_stage, submitted_at, claim_items.nature AS natures, principal, fixed_interest, penalty,
        (SELECT confirmed_principal, confirmed_interest, confirmed_penalty, version FROM ONLY claim_decision
          WHERE submission_id = $parent.id AND published_at != NONE ORDER BY version DESC LIMIT 1) AS decision
      FROM claim_submission WHERE status != "draft" AND submitted_at != NONE ORDER BY submitted_at, id;
      /* redact */
    `);
    if (!prior || (prior.body && (!prior.protection_key || !prior.evidence))) {
      throw new HttpError(503, "observer-publication-unavailable", "聚合快照暂不可用");
    }
    const key = prior.protection_key ?? generateToken();
    const prepared = prepareSnapshot(rows, prior, key, now());
    if (prepared.status !== "published") return { status: prepared.status };

    const [revision] = await retryAtomicConflict(() => db.query<[number | undefined]>(`
      UPDATE ONLY observer_snapshot:published SET revision += 1, body = $body,
        protection_key = $key, evidence = $evidence WHERE revision = $expected RETURN VALUE revision;
      /* redact */
    `, { body: prepared.body, key, evidence: prepared.evidence, expected: prior.revision }).collect());
    if (revision === prior.revision + 1) return { status: "published" };
  }
  throw new HttpError(409, "observer-publication-conflict", "快照正在更新，请重试");
}
