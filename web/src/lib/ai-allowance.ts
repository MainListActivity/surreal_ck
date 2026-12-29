import {
  AI_CHAT_ACTION_KEY,
  type AiAllowanceBucketView,
  type AiAllowanceLedgerView,
  type AiAllowanceSnapshot,
  type AiAllowanceSource, aiAllowancePlanPrefix, aiAllowanceConsumptionReason,
  emptyAiAllowanceBalance, addAiAllowanceBalance,
} from "@surreal-ck/shared";
import type { SurrealConn } from "./surreal";
import { recordValueToString } from "./record-id";
import { localeTag, type Locale } from "./i18n/locale";
import { aiZh, type AiMessages } from "./i18n/ai.zh";

/** 账本条目对客户可读的类别名。 */
export const aiAllowanceLedgerKindLabels: Record<AiAllowanceLedgerView["kind"], string> = aiZh.ledgerKind;

/** 预留/释放仅在可用和冻结间移动，不是独立扣费/充值。 */
export function aiAllowanceLedgerSign(kind: AiAllowanceLedgerView["kind"]): "+" | "-" | "" {
  if (kind === "reserve" || kind === "release" || kind === "expire") return "";
  return kind === "grant" ? "+" : "-";
}

/** 客户抽屉只读取展示所需字段。详细审计备注不进入此视图，保留原始账本不变。 */
export type DrawerAllowance = Omit<AiAllowanceSnapshot, "entries" | "notices"> & {
  entries: Pick<AiAllowanceLedgerView, "id" | "kind" | "amount" | "created_at">[];
  notices: { threshold: 50 | 80 | 100 }[];
};

/** 额度桶类别名。 */
export const aiAllowanceBucketKindLabels: Record<AiAllowanceBucketView["kind"], string> = aiZh.bucketKind;

/** 账本/桶时间统一短格式（本地时区 MM-DD HH:mm）。 */
export function formatAllowanceTime(iso: string, language: Locale = "zh"): string {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "";
  return new Intl.DateTimeFormat(localeTag(language), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(time));
}

/** 桶当前状态的可读标签：已过期 > 已终止 > 已暂停 > 生效中。 */
export function aiAllowanceBucketStatusLabel(
  bucket: Pick<AiAllowanceBucketView, "expired" | "status" | "terminated" | "consumptionReason">,
  copy: AiMessages = aiZh,
): string {
  if (bucket.consumptionReason === "source_mismatch") return copy.bucketStatus.sourceMismatch;
  if (bucket.consumptionReason === "pending") return copy.bucketStatus.pending;
  if (bucket.consumptionReason === "invalid") return copy.bucketStatus.invalid;
  if (bucket.expired) return copy.bucketStatus.expired;
  if (bucket.terminated) return copy.bucketStatus.terminated;
  if (bucket.status === "suspended") return copy.bucketStatus.suspended;
  return copy.bucketStatus.active;
}

/**
 * LCA05 工作区共享 AI 额度：浏览器直连 workspace db 只读账本
 * （成员 FOR select 放行；写入全部由服务端 root 经门禁落账）。
 */

function asString(value: unknown): string {
  return String(recordValueToString(value) ?? "");
}

function asNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function asIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? "");
}

function asDateMs(value: unknown): number {
  const t = value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(t) ? t : 0;
}

export async function loadAiAllowanceSnapshot(
  conn: Pick<SurrealConn, "query">,
  source: AiAllowanceSource | null = null,
  signal?: AbortSignal,
): Promise<DrawerAllowance> {
  const read = <T>(sql: string, bindings?: Record<string, unknown>) => signal
    ? conn.query<T>(sql, bindings, { signal })
    : bindings === undefined ? conn.query<T>(sql) : conn.query<T>(sql, bindings);
  const [rateRows, bucketRows, entryRows, noticeRows] = await Promise.all([
    read<Record<string, unknown>>(
      `SELECT id, amount, revision, revision_label, tier_label FROM ai_rate_card
       WHERE action_key = $action AND status = "active" ORDER BY revision DESC LIMIT 1`,
      { action: AI_CHAT_ACTION_KEY },
    ),
    read<Record<string, unknown>>(
      `SELECT id, kind, label, period_key, total, available, reserved, settled, status,
              terminated_at, effective_from, expires_at
       FROM ai_allowance_bucket ORDER BY expires_at ASC`,
    ),
    read<Record<string, unknown>>(
      `SELECT id, kind, amount, created_at FROM ai_ledger_entry ORDER BY created_at DESC LIMIT 20`,
    ),
    read<Record<string, unknown>>(
      `SELECT threshold, created_at FROM ai_allowance_notice ORDER BY created_at DESC LIMIT 1`,
    ),
  ]);

  const now = Date.now();
  const prefix = aiAllowancePlanPrefix(source, now);
  const buckets: AiAllowanceBucketView[] = bucketRows.map((row) => {
    const expiresAt = asIso(row.expires_at);
    return {
      id: asString(row.id),
      kind: String(row.kind) as AiAllowanceBucketView["kind"],
      label: typeof row.label === "string" ? row.label : "",
      period_key: asString(row.period_key),
      total: asNumber(row.total),
      available: asNumber(row.available),
      reserved: asNumber(row.reserved),
      settled: asNumber(row.settled),
      status: row.status === "suspended" ? "suspended" : "active",
      effective_from: asIso(row.effective_from),
      expires_at: expiresAt,
      expired: asDateMs(row.expires_at) <= now,
      terminated: row.terminated_at != null,
      consumptionReason: aiAllowanceConsumptionReason({
        kind: String(row.kind), period_key: asString(row.period_key), status: String(row.status),
        terminated_at: row.terminated_at, effective_from: asIso(row.effective_from), expires_at: expiresAt,
      }, prefix, now),
    };
  });

  const rate = rateRows[0];
  const snapshot: DrawerAllowance = {
    metered: rate !== undefined,
    quote: rate
      ? {
          action: AI_CHAT_ACTION_KEY,
          amount: asNumber(rate.amount),
          revisionLabel: asString(rate.revision_label),
          tierLabel: typeof rate.tier_label === "string" ? rate.tier_label : "",
        }
      : null,
    ...emptyAiAllowanceBalance(),
    buckets,
    entries: entryRows.map((row) => ({
      id: asString(row.id),
      kind: String(row.kind) as AiAllowanceLedgerView["kind"],
      amount: asNumber(row.amount),
      created_at: asIso(row.created_at),
    })),
    notices: noticeRows.map((row) => ({
      threshold: asNumber(row.threshold) as 50 | 80 | 100,
    })),
  };

  for (const bucket of buckets) {
    addAiAllowanceBalance(snapshot, bucket.consumptionReason ?? "invalid", bucket.available, bucket.reserved);
  }
  return snapshot;
}
