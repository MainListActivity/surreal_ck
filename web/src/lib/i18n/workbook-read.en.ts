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
  templateMissing: "This template no longer exists.",
} satisfies typeof workbookReadZh;
