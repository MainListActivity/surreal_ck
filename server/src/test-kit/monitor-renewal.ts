import type { Queryable } from "../test-subjects/store";
import { renewSubjectTransaction } from "./renewal-transaction";
import { sendCompanyOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";

/** 距到期不足 15 天即续（老板裁决 2026-12-10：服务端确定性续期，不依赖任何人或 AI）。 */
export const MONITOR_RENEW_THRESHOLD_MS = 15 * 24 * 3600 * 1000;
const TEST_KIT_TTL_MS = 30 * 24 * 3600 * 1000;

function firstArray(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) return [];
  const first = result[0];
  return Array.isArray(first) ? first as Record<string, unknown>[] : [];
}

/**
 * 登记监控主体确定性续期：每轮对 env 登记的主体（TEST_KIT_MONITOR_SUBJECTS）检查
 * expires_at，距到期不足 15 天即以续期单事务延展 30 天（与 test_kit_renew 同事务，
 * 与 TTL 清理共用认领栅栏）。失败走公司 ops_alert——监控主体静默过期 = 监控失明。
 * 仅限登记主体；其余 test-kit 主体不受影响，照旧 30 天回收。
 */
export async function runMonitorSubjectRenewal(deps: {
  systemDb: Queryable;
  subjects: readonly string[];
  now?: () => Date;
  renewThresholdMs?: number;
  alert?: (alert: OpsAlert) => Promise<void>;
  log?: (event: string, detail: Record<string, unknown>) => void;
}): Promise<{ renewed: number; skipped: number; failed: number }> {
  const now = deps.now?.() ?? new Date();
  const threshold = deps.renewThresholdMs ?? MONITOR_RENEW_THRESHOLD_MS;
  const alert = deps.alert ?? sendCompanyOpsAlert;
  const log = deps.log ?? (() => {});
  let renewed = 0, skipped = 0, failed = 0;
  for (const subject of deps.subjects) {
    try {
      const row = firstArray(await deps.systemDb.query(
        `SELECT subject, expires_at FROM test_subject WHERE subject = $subject LIMIT 1;`,
        { subject },
      ))[0] as { expires_at?: string | Date } | undefined;
      if (!row) {
        failed += 1;
        await alert({
          key: `test-kit-monitor-renewal:${subject}`,
          severity: "critical",
          title: "合成监控主体未登记或已被回收",
          detail: { subject, reason: "subject_row_missing" },
        });
        continue;
      }
      const expiresAt = new Date(row.expires_at as string);
      if (expiresAt.getTime() - now.getTime() >= threshold) {
        skipped += 1;
        continue;
      }
      const next = new Date(now.getTime() + TEST_KIT_TTL_MS);
      const lease = new Date(now.getTime() + 2 * 60_000);
      const outcome = await renewSubjectTransaction(deps.systemDb, subject, next, lease);
      if (outcome === "blocked") {
        // 清理持栅栏是瞬态——下轮重试即可，不达 15 天阈值紧迫性，不告警。
        skipped += 1;
        log("monitor.renew_blocked", { subject });
        continue;
      }
      renewed += 1;
      log("monitor.renewed", { subject, expiresAt: next.toISOString() });
    } catch (error) {
      failed += 1;
      await alert({
        key: `test-kit-monitor-renewal:${subject}`,
        severity: "critical",
        title: "合成监控主体续期失败",
        detail: { subject, message: error instanceof Error ? error.message : String(error) },
      }).catch(() => {});
    }
  }
  return { renewed, skipped, failed };
}
