import { createHash } from "node:crypto";
import type { Queryable } from "../test-subjects/store";
import { renewSubjectTransaction } from "./renewal-transaction";
import { sendCompanyOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";
import { normalizeProtectedEmails } from "./protected-fixtures";
import { dateTimeTimestamp } from "../db/surreal-values";

/** 距到期不足 15 天即续（老板裁决 2026-12-10：服务端确定性续期，不依赖任何人或 AI）。 */
export const MONITOR_RENEW_THRESHOLD_MS = 15 * 24 * 3600 * 1000;
const TEST_KIT_TTL_MS = 30 * 24 * 3600 * 1000;

function firstArray(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) return [];
  const first = result[0];
  return Array.isArray(first) ? first as Record<string, unknown>[] : [];
}

/**
 * 登记监控主体/受保护夹具确定性续期：每轮对 env 登记的主体（TEST_KIT_MONITOR_SUBJECTS）
 * 与受保护邮箱（TEST_KIT_PROTECTED_EMAILS）解析出的主体检查 expires_at，距到期不足 15 天
 * 即以续期单事务延展 30 天（与 test_kit_renew 同事务，与 TTL 清理共用认领栅栏）。
 * 失败走公司 ops_alert——监控主体静默过期 = 监控失明。其余 test-kit 主体不受影响，照旧 30 天回收。
 */
export async function runMonitorSubjectRenewal(deps: {
  systemDb: Queryable;
  subjects: readonly string[];
  /** 受保护夹具邮箱；按 test_subject.email 解析 subject 后与显式 subjects 同规则续期。 */
  protectedEmails?: readonly string[];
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
  const subjects = new Set(deps.subjects);
  for (const email of normalizeProtectedEmails(deps.protectedEmails)) {
    const matches = firstArray(await deps.systemDb.query(
      `SELECT subject FROM test_subject WHERE email != NONE AND string::lowercase(email) = $email LIMIT 2;`,
      { email },
    ));
    if (matches.length === 1) {
      subjects.add(String(matches[0]!.subject));
      continue;
    }
    failed += 1;
    const emailHash = createHash("sha256").update(email).digest("hex").slice(0, 12);
    await alert({
      key: `test-kit-protected-renewal:${emailHash}`,
      severity: "critical",
      title: matches.length === 0 ? "受保护合成监控夹具未登记或已被回收" : "受保护合成监控夹具邮箱匹配不唯一",
      detail: { emailHash, matches: matches.length },
    }).catch(() => {});
  }
  for (const subject of subjects) {
    try {
      const row = firstArray(await deps.systemDb.query(
        `SELECT subject, expires_at FROM test_subject WHERE subject = $subject LIMIT 1;`,
        { subject },
      ))[0] as { expires_at?: unknown } | undefined;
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
      const expiresAtMs = dateTimeTimestamp(row.expires_at);
      if (expiresAtMs - now.getTime() >= threshold) {
        skipped += 1;
        continue;
      }
      const next = new Date(now.getTime() + TEST_KIT_TTL_MS);
      const outcome = await renewSubjectTransaction(deps.systemDb, subject, next);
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
