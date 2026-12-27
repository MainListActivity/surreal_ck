import { isWorkbookWriteArchived, isWriteOutcomeUnconfirmed, WORKBOOK_WRITE_ARCHIVED, WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { StringRecordId } from "surrealdb";
import { loadBankruptcyDeadlineFacts } from "@surreal-ck/shared/bankruptcy-deadlines";
import type {
  ClaimsRiskStore,
  ClaimsWorkbook,
  DailyRunState,
  RiskReminder,
} from "./daily-claims-risk";

export type EmployeeQuerySession = {
  query<T = Record<string, unknown>>(sql: string, params?: Record<string, unknown>): Promise<T[]>;
};

function recordString(value: unknown): string {
  return value == null ? "" : String(value);
}

function errorMessage(cause: unknown): string {
  if (isWorkbookWriteArchived(cause)) return WORKBOOK_WRITE_ARCHIVED;
  if (isWriteOutcomeUnconfirmed(cause)) return WORKBOOK_WRITE_UNCONFIRMED;
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.slice(0, 500);
}

export function createSurrealClaimsRiskStore(session: EmployeeQuerySession): ClaimsRiskStore {
  let notificationOwner: StringRecordId | null | undefined;

  async function owner(): Promise<StringRecordId | null> {
    if (notificationOwner !== undefined) return notificationOwner;
    const rows = await session.query<{ id: unknown }>(
      'SELECT id, created_at FROM user WHERE kind = "human" AND is_admin = true AND disabled_at = NONE ORDER BY created_at ASC LIMIT 1',
    );
    notificationOwner = rows[0]?.id == null ? null : new StringRecordId(recordString(rows[0].id));
    return notificationOwner;
  }

  return {
    async beginDailyRun(checkDate: string): Promise<DailyRunState> {
      // UPSERT ... WHERE 单语句 CAS：行缺失 → 插入 running；非 completed →
      // 夺回 running（重试 failed/running 残留）；completed → 空集跳过。
      // 不用 ON DUPLICATE：RECORD 会话下其未限定字段引用求值为 NONE，条件恒真。
      const rows = await session.query<{ status: string }>(
        `UPSERT risk_check_run SET
          check_date = $checkDate,
          status = "running",
          employee = fn::current_user(),
          started_at = time::now(),
          completed_at = NONE,
          error_message = NONE
        WHERE check_date = $checkDate AND status != "completed"
        RETURN AFTER`,
        { checkDate },
      );
      if (rows.length === 1 && rows[0]?.status === "running") return "acquired";
      if (rows.length === 0) {
        const verified = await session.query<{ status: string }>(
          "SELECT status FROM risk_check_run WHERE check_date = $checkDate LIMIT 2", { checkDate },
        );
        if (verified.length === 1 && verified[0]?.status === "completed") return "completed";
      }
      throw new Error(WORKBOOK_WRITE_UNCONFIRMED);
    },

    async loadEnabledWorkbooks(): Promise<ClaimsWorkbook[]> {
      const workbooks = await session.query<{ id: unknown; name?: unknown }>(
        `SELECT id, name FROM workbook
         WHERE risk_reminders_enabled = true
           AND template.key = "bankruptcy-claims"`,
      );
      const result: ClaimsWorkbook[] = [];
      for (const workbook of workbooks) {
        const id = recordString(workbook.id);
        if (!id) continue;
        const sheets = await session.query<{ template_sheet_key?: unknown; table_name?: unknown }>(
          "SELECT template_sheet_key, table_name FROM sheet WHERE workbook = $workbook",
          { workbook: new StringRecordId(id) },
        );
        const mapped: ClaimsWorkbook["sheets"] = {};
        for (const sheet of sheets) {
          const key = String(sheet.template_sheet_key ?? "");
          const tableName = String(sheet.table_name ?? "");
          if ((key === "creditors" || key === "materials" || key === "tasks") && tableName) {
            mapped[key] = tableName;
          }
        }
        result.push({ id, name: String(workbook.name ?? "未命名工作簿"), sheets: mapped });
      }
      return result;
    },

    loadSheetRecords(tableName: string) {
      return session.query<Record<string, unknown>>("SELECT * FROM type::table($table)", { table: tableName });
    },

    loadBankruptcyDeadlineFacts: () => loadBankruptcyDeadlineFacts(session),

    async saveReminder(reminder: RiskReminder): Promise<boolean> {
      const toUser = await owner();
      if (!toUser) return false;
      const saved = await session.query<{ id?: unknown }>(
        `INSERT INTO user_notification $content
         ON DUPLICATE KEY UPDATE dedupe_key = $input.dedupe_key
         RETURN AFTER`,
        {
          content: {
            dedupe_key: reminder.dedupeKey,
            to_user: toUser,
            // purpose 显式归因，不再依赖 schema 默认值（044 起默认桶为 "info"）。
            purpose: "claims-risk",
            workbook: new StringRecordId(reminder.workbookId),
            related_record: new StringRecordId(reminder.recordId),
            risk_type: reminder.riskType,
            title: reminder.title,
            body: reminder.body,
            severity: reminder.severity,
            requested_action: "查看命中数据并决定是否处理",
            matched_fields: reminder.matchedFields,
            rule: reminder.rule,
            checked_at: reminder.checkedAt,
          },
        },
      );
      if (saved.length !== 1 || saved[0]?.id == null) throw new Error(WORKBOOK_WRITE_UNCONFIRMED);
      return true;
    },

    async completeDailyRun(checkDate: string, checkedAt: Date): Promise<void> {
      const saved = await session.query<{status?: unknown}>(
        `UPDATE risk_check_run SET
           status = "completed",
           completed_at = $checkedAt,
           error_message = NONE
         WHERE check_date = $checkDate RETURN AFTER`,
        { checkDate, checkedAt },
      );
      if (saved.length !== 1 || saved[0]?.status !== "completed") throw new Error(WORKBOOK_WRITE_UNCONFIRMED);
    },

    async failDailyRun(checkDate: string, cause: unknown): Promise<void> {
      await session.query(
        `UPDATE risk_check_run SET
           status = "failed",
           error_message = $message
         WHERE check_date = $checkDate AND status != "completed"`,
        { checkDate, message: errorMessage(cause) },
      );
    },
  };
}
