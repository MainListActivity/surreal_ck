import type { workbookReadZh } from "./workbook-read.zh";

export const workbookReadEn = {
  deletedRecord: "Deleted record",
  systemUser: "System: User",
  displayName: "Display name",
  email: "Email",
  listDisconnected: "Lost the database connection before the workbook list loaded.",
  listDenied: "You don’t have permission to view the workbook list.",
  listFailed: "Could not load workbooks.",
  structureDenied: "Only workspace administrators can change the table structure.",
  trashRunningWorkflow: "This workbook cannot be moved to Trash while a workflow from the last 30 days is running. Finish or cancel the workflow first.",
  trashOpenMeeting: "This workbook cannot be moved to Trash while a meeting is in progress. End the meeting or wait until it expires.",
  trashUnknownMeeting: "This workbook cannot be moved to Trash while an online meeting is still open. End or close the meeting first.",
  trashActiveClaimLink: "This workbook cannot be moved to Trash while creditor links are active. Open “Creditor filing links” and select “Revoke” for each active link.",
  templateMissing: "This template no longer exists.",
} satisfies typeof workbookReadZh;
