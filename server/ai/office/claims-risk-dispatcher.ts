import { StringRecordId } from "surrealdb";
import { runDailyClaimsRiskCheck, type ClaimsRiskStore } from "./daily-claims-risk";
import type {
  EmployeeTriggerRuntime,
  TriggerSession,
} from "./employee-trigger-runtime";
import { createSurrealClaimsRiskStore, type EmployeeQuerySession } from "./surreal-claims-risk-store";

/**
 * 每日债权风险提醒的资格检查、开岗与投递。检查和提醒在员工执行窗口内运行。
 */

export const CLAIMS_RISK_REASON = "daily-claims-risk";

export type RootEmployeeProvisioningSession = {
  query<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): Promise<T[]>;
};

const CLAIMS_RISK_EMPLOYEE_SUBJECT = "claims-risk-reminder";
export const CLAIMS_RISK_EMPLOYEE_ID = "user:claims_risk_reminder";

export async function ensureClaimsRiskEmployee(
  root: RootEmployeeProvisioningSession,
  generateSecret: () => string = () => `${crypto.randomUUID()}${crypto.randomUUID()}`,
): Promise<{ employeeId: string; subject: string; secret: string }> {
  let employees = await root.query<{ id: unknown; subject?: unknown }>(
    `SELECT id, subject FROM ${CLAIMS_RISK_EMPLOYEE_ID}`,
  );
  if (employees.length === 0) {
    await root.query(
      `CREATE ${CLAIMS_RISK_EMPLOYEE_ID} CONTENT {
        email: "claims-risk-reminder@virtual.local",
        subject: $subject,
        kind: "virtual",
        is_admin: false,
        display_name: "债权风险提醒专员",
        virtual_profile: { status: "active", role_key: "claims-risk-reminder" }
      }`,
      { subject: CLAIMS_RISK_EMPLOYEE_SUBJECT },
    );
    employees = [{ id: CLAIMS_RISK_EMPLOYEE_ID, subject: CLAIMS_RISK_EMPLOYEE_SUBJECT }];
  }
  const employeeId = typeof employees[0]?.id === "string" ? employees[0].id : CLAIMS_RISK_EMPLOYEE_ID;
  const employeeRecord = new StringRecordId(employeeId);
  const subject = typeof employees[0]?.subject === "string"
    ? employees[0].subject
    : CLAIMS_RISK_EMPLOYEE_SUBJECT;
  const credentials = await root.query<{ secret?: unknown }>(
    "SELECT secret FROM employee_credential WHERE employee = $employee LIMIT 1",
    { employee: employeeRecord },
  );
  if (typeof credentials[0]?.secret === "string" && credentials[0].secret) {
    return { employeeId, subject, secret: credentials[0].secret };
  }
  const secret = generateSecret();
  await root.query(
    `INSERT INTO employee_credential {
      employee: $employee,
      secret: $secret,
      created_at: time::now()
    }
    ON DUPLICATE KEY UPDATE secret = $input.secret, rotated_at = time::now()`,
    { employee: employeeRecord, secret },
  );
  return { employeeId, subject, secret };
}

const shanghaiDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function shanghaiDateKey(date: Date): string {
  const parts = shanghaiDateFormat.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export async function claimsRiskEnabled(root: TriggerSession): Promise<boolean> {
  const [workbooks, employees] = await root.query<[{ id: unknown }[], { status?: string }[]]>(
    `SELECT id FROM workbook
       WHERE risk_reminders_enabled = true AND template.key = "bankruptcy-claims"
       LIMIT 1;
     SELECT virtual_profile.status AS status FROM ${CLAIMS_RISK_EMPLOYEE_ID};`,
  );
  return workbooks.length > 0 && (employees.length === 0 || employees[0]?.status === "active");
}

function rowQuery(session: TriggerSession): EmployeeQuerySession {
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>) {
      const results = await session.query<[T[]]>(sql, params);
      return results?.[0] ?? [];
    },
  };
}

/**
 * 把债权风险岗位逻辑挂到 trigger runtime：handler 拿到的 session 就是该员工的
 * RECORD 会话，所有业务写（risk_check_run / user_notification）归因到员工本人。
 * checkDate 以 payload_ref 引用传递，与幂等键里的日期一致。
 *
 * 岗位级副作用经 runEffect 记账（VER04）：崩溃发生在"效果已提交、snapshot
 * 未更新"之间时，重放窗口读到 committed 账本直接回既有结果，不重复执行检查。
 * 账本内部的 reminder 落库本身还有 dedupe_key 唯一索引兜底——两层幂等。
 */
export function registerClaimsRiskHandler(
  runtime: Pick<EmployeeTriggerRuntime, "registerHandler">,
  deps: { now?: () => Date; storeFor?: (session: TriggerSession) => ClaimsRiskStore } = {},
): void {
  const now = deps.now ?? (() => new Date());
  const storeFor = deps.storeFor
    ?? ((session: TriggerSession) => createSurrealClaimsRiskStore(rowQuery(session)));
  runtime.registerHandler(CLAIMS_RISK_REASON, async ({ trigger, session, effects }) =>
    effects.runEffect("risk-check", () =>
      runDailyClaimsRiskCheck(storeFor(session), {
        checkDate: trigger.payloadRef ?? shanghaiDateKey(now()),
        checkedAt: now(),
      }),
    ),
  );
}

export async function dispatchClaimsRiskReminder(
  runtime: Pick<EmployeeTriggerRuntime, "enqueue">,
  root: TriggerSession,
  database: string,
  checkDate: string,
) {
  const idempotencyKey = `${CLAIMS_RISK_REASON}:${CLAIMS_RISK_EMPLOYEE_ID}:${checkDate}`;
  const [existing] = await root.query<[unknown[]]>(
    "SELECT VALUE id FROM employee_trigger WHERE idempotency_key = $key LIMIT 1;",
    { key: idempotencyKey },
  );
  if (existing[0] != null) return { outcome: "coalesced" as const, triggerId: String(existing[0]) };

  const { employeeId } = await ensureClaimsRiskEmployee(rowQuery(root));
  return runtime.enqueue({
    database,
    employeeId,
    reason: CLAIMS_RISK_REASON,
    payloadRef: checkDate,
    chainDepth: 0,
    idempotencyKey,
  });
}
