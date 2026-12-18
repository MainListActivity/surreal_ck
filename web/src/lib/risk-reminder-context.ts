import type { AiContextSnapshot, RecordIdString } from "@surreal-ck/shared";
import type { RiskNotification } from "./risk-notifications";

export function buildRiskReminderAiContext(notification: RiskNotification): AiContextSnapshot {
  return {
    route: { screen: "notification", workbookId: notification.workbookId },
    workbook: {
      id: notification.workbookId as RecordIdString,
      name: notification.workbookName,
    },
    sheet: null,
    selectedRow: {
      id: notification.recordId as RecordIdString,
      label: notification.title,
      visibleValues: {
        ...notification.matchedFields,
        rule: notification.rule,
        checked_at: notification.checkedAt,
      },
    },
    contextHint: `${notification.workbookName} / ${notification.title}`,
  };
}
