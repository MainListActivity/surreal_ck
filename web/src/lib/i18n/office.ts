import { officeEn } from "./office.en";
import { localeTag, messageScope, type Locale } from "./locale";
import { officeRecordPatterns, officeZh, type OfficeMessages } from "./office.zh";
import type { OfficeActivityItem, OfficeEmployee, OfficeNotification, OfficeRiskType, OfficeTask } from "../office-data";

export const officeCatalog = messageScope(officeZh, officeEn);

export function officeActivityTitle(item: OfficeActivityItem, copy: OfficeMessages): string {
  const localized = officeGeneratedText(item.id, item.detail, copy);
  const title = localized === item.detail ? item.title : localized.length > 60 ? `${localized.slice(0, 59)}…` : localized;
  switch (item.kind) {
    case "task": return copy.taskActivity(copy.taskStatus[item.status], title);
    case "notification": return copy.withDetail(
      copy.notificationPurpose[item.purpose], officeNotificationTitle(item, copy) || copy.officeNotification,
    );
    default: return copy.withDetail(copy.activityKind[item.kind], title);
  }
}

type RecordPattern = keyof typeof officeRecordPatterns;
const generatedRecords: [RegExp, RecordPattern[]][] = [
  [/^office_message:pm_accept_/, ["acceptMessage"]],
  [/^office_message:pm_ask_/, ["askMessage"]],
  [/^office_message:pm_answer_/, ["answerMessage"]],
  [/^office_message:pm_reject_/, ["rejectMessage"]],
  [/^office_message:analyst_inspect_/, ["analystMessage"]],
  [/^office_report:pm_report_/, ["completedReport", "blockedReport", "reportReview", "reportReassign", "reportFollowUp", "reportNext"]],
  [/^office_report:pm_answer_/, ["answerReport", "answerNext"]],
  [/^office_report:analysis_/, ["analystReport", "analystNext"]],
  [/^office_report:result_/, ["ddlReport", "ddlNext", "ddlRetry"]],
  [/^office_task:analysis_/, ["analystGoal"]],
  [/^office_task:sub_/, ["delegationGoal"]],
  [/^office_ddl_intent:ddl_/, ["ddlRationale", "ddlImpactText"]],
];

export function officeGeneratedText(id: string, text: string, copy: OfficeMessages): string {
  if (copy === officeZh) return text;
  for (const [record, keys] of generatedRecords) {
    if (!record.test(id)) continue;
    for (const key of keys) {
      const match = officeRecordPatterns[key].exec(text);
      if (!match) continue;
      const parts = match.slice(1);
      if (key === "answerMessage" || key === "answerReport") {
        const action = (["answered", "rejected", "cancelled"] as const).find((value) => officeZh[value] === parts[1]);
        if (action) parts[1] = copy[action];
      } else if (key === "ddlReport") {
        const status = parts[0];
        if (status in copy.ddlStatus) parts[0] = copy.ddlStatus[status as keyof OfficeMessages["ddlStatus"]];
        if (!/^\d+$/u.test(parts[1])) parts[1] = "";
      }
      return copy.generated[key](parts);
    }
  }
  return text;
}

export function officeNotificationTitle(item: { riskType: OfficeRiskType | null; title: string }, copy: OfficeMessages): string {
  for (const key of ["askFreeText", "askConfirm", "askChoice"] as const) {
    if (item.title === officeZh[key]) return copy[key];
  }
  if (!item.riskType || copy === officeZh) return item.title;
  const label = copy.riskTypes[item.riskType];
  const prefix = officeZh.riskTypes[item.riskType] + officeZh.separator;
  if (!item.title.startsWith(prefix)) return label;
  const subject = item.title.slice(prefix.length);
  const name = subject === officeZh.riskSubjects[item.riskType] ? copy.riskSubjects[item.riskType] : subject;
  return name ? copy.withDetail(label, name) : label;
}

export function officeNotificationBody(item: OfficeNotification, copy: OfficeMessages): string {
  if (copy === officeZh) return item.body;
  if (item.riskType) return copy.riskRules[item.riskType];
  const intent = item.payload.ddl_intent;
  if (typeof intent === "string") {
    const match = officeRecordPatterns.ddlRequestBody.exec(item.body);
    if (match) {
      return copy.generated.ddlRequestBody([
        officeGeneratedText(intent, match[1], copy), officeGeneratedText(intent, match[2], copy),
      ]);
    }
  }
  return item.body;
}

export function officeResolution(text: string, copy: OfficeMessages): string {
  const action = (["answered", "rejected", "cancelled"] as const).find((key) => officeZh[key] === text);
  return action ? copy[action] : text;
}

export function officeTaskResult(task: OfficeTask, copy: OfficeMessages): string | null {
  const status = task.resultStatus;
  if (!status) return task.resultSummary;
  switch (status.code) {
    case "structure": return copy.ddlResult(copy.ddlStatus[status.status]);
    case "request": return copy[status.action];
    case "inspected": return copy.taskResult.inspected(status.count);
    case "failed": return status.error;
    default: return copy.taskResult[status.code];
  }
}

export function officeRiskValue(field: string, value: unknown, copy: OfficeMessages, language: Locale): string {
  if (language === "zh") return String(value);
  if (typeof value === "boolean") return value ? copy.yes : copy.no;
  if (typeof value === "number") return new Intl.NumberFormat(localeTag(language)).format(value);
  if (field === "due_date" && typeof value === "string") return officeTime(value, language);
  if (field === "status") {
    for (const [key, label] of Object.entries(officeZh.riskStatus)) {
      if (value === label || value === key) return copy.riskStatus[key as keyof OfficeMessages["riskStatus"]];
    }
  }
  return String(value);
}

export function officeMemberName(member: OfficeEmployee, copy: OfficeMessages): string {
  if (member.isVirtual) {
    if (member.roleKey === "project-manager" && member.displayName === officeZh.projectManager) return copy.projectManager;
    if (member.roleKey === "data-analyst" && member.displayName === officeZh.analyst) return copy.analyst;
  }
  return member.displayName || copy.memberFallback;
}

export function officeError(language: Locale, fallback: string, detail: unknown): string {
  if (language === "en") return fallback;
  return (detail instanceof Error ? detail.message : typeof detail === "string" ? detail : "") || fallback;
}

export function officeTime(value: string | null, language: Locale): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(localeTag(language));
}
