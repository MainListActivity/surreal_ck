import { isWorkbookWriteArchived } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota/errors";
import { mapQuotaFailure } from "@surreal-ck/shared/native-quota/failures";
import type { CapacityGap, QuotaFailure, QuotaFailureViewer } from "@surreal-ck/shared/native-quota";
import { isUnresolvedLock } from "@surreal-ck/shared/unresolved-lock";
import { isRetryableConflict } from "surrealdb";
import type { DataTableRuntimeError } from "./data-table-runtime";
import { isImportWriteUnconfirmed } from "./import-write-ack";

type ResourceIssueCode = "record-limit" | "field-limit" | "table-limit";
type FixedIssueCode =
  | "quota-limit" | "quota-changed" | "quota-unavailable"
  | "add-field-lapsed" | "add-field-denied" | "structure-denied" | "write-denied"
  | "cell-conflict" | "stale" | "schema"
  | "network" | "preflight-connection" | "checking" | "unconfirmed" | "delete-unconfirmed"
  | "session" | "missing" | "maintenance" | "workbook-archived" | "not-submitted" | "field-in-use" | "confirm-removal" | "field-missing" | "rejected" | "unknown";
/** savedRows：同一批更改里已经写入的行数，避免把部分成功说成全部没有保存。 */
export type WriteIssue = Readonly<{ code: FixedIssueCode; savedRows?: number }> |
  Readonly<{ code: ResourceIssueCode; limit?: number; savedRows?: number }>;
export type WriteSurface = "data" | "structure";

function capacityIssue(limits: readonly { resource: "record" | "table" | "field"; limit?: unknown }[]): WriteIssue {
  const first = limits.find((limit) => limit.resource === "record") ?? limits[0];
  if (!first) return { code: "quota-limit" };
  const code = `${first.resource}-limit` as const;
  const n = typeof first.limit === "bigint" ? Number(first.limit) : first.limit;
  // Do not project table names, rule IDs, other tables or participant-only limits into the UI.
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? { code, limit: n } : { code };
}

export function issueFromCapacity(gaps: readonly CapacityGap[]): WriteIssue {
  return capacityIssue(gaps);
}

export function issueFromQuota(failure: QuotaFailure): WriteIssue {
  if (failure.kind === "exceeded") return capacityIssue(failure.violations);
  return { code: failure.kind === "policy_changed" ? "quota-changed" : "quota-unavailable" };
}

export function issueFromRuntime(failure: DataTableRuntimeError, surface: WriteSurface = "data"): WriteIssue {
  if (failure.quotaFailure) return issueFromQuota(failure.quotaFailure);
  if (failure.writeIssue) return failure.writeIssue;
  switch (failure.code) {
    case "validation": return { code: "schema" };
    case "permission-denied": return { code: surface === "structure" ? "structure-denied" : "write-denied" };
    case "conflict": return { code: failure.conflict ? "cell-conflict" : "stale" };
    case "quota-exceeded": return { code: "quota-limit" };
    case "quota-policy-changed": return { code: "quota-changed" };
    case "quota-unavailable": return { code: "quota-unavailable" };
    case "outcome-unknown": return { code: "unconfirmed" };
    case "unavailable": return { code: "network" };
    case "not-found": return { code: "missing" };
    case "closed": return { code: "preflight-connection" };
    case "unexpected": return { code: "unknown" };
  }
}

function kind(value: unknown): string | undefined {
  const k = (typeof value === "object" && value !== null && "kind" in value) ? value.kind : undefined;
  return typeof k === "string" ? k : undefined;
}

/** 严格结构表没有该字段时，数据库拒绝整条写入；返回字段名供调用方判断，不进入界面。 */
export function missingFieldRejection(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /^Found field '([^']+)', but no such field exists for table /.exec(message.trim())?.[1];
}

/** Only a fixed category and an allowlisted numeric limit may reach the UI. */
export function issueFromWriteCause(
  error: unknown,
  surface: WriteSurface = "data",
  viewer: QuotaFailureViewer = { kind: "participant" },
): WriteIssue {
  if (isWorkbookWriteArchived(error)) return { code: "workbook-archived" };
  if (extractNativeQuotaError(error)) return issueFromQuota(mapQuotaFailure(error, viewer));
  const seen = new Set<unknown>();
  for (let e = error; e && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    const category = kind(e);
    const detail = e as { details?: { kind?: unknown; details?: unknown }; message?: unknown; name?: unknown };
    const message = typeof e === "string" ? e : typeof detail.message === "string" ? detail.message : "";
    if (
      (category === "NotAllowed" && detail.details?.kind === "Auth" &&
        /^(?:TokenExpired|SessionExpired|InvalidAuth)$/.test(kind(detail.details.details) ?? "")) ||
      /^(?:AuthenticationError|SessionExpiredError|InvalidAuthError)$/.test(String(detail.name ?? ""))
    ) return { code: "session" };
    // Retained workspaces may still use the old event guard. The three
    // exact codes are public behavior; do not infer a numeric limit from them.
    const legacy = /^(?:Error while processing event resource_quota_guard: )?(?:An error occurred: )?quota-(records|fields|sheets)-exceeded$/i.exec(message.trim())?.[1]?.toLowerCase();
    if (legacy) return { code: legacy === "records" ? "record-limit" : legacy === "fields" ? "field-limit" : "table-limit" };
    if (message === "bulk-live-not-quiet") return { code: "preflight-connection" };
    if (message === "workspace-read-only") return { code: "maintenance" };
    if (isImportWriteUnconfirmed(e) || category === "Connection" || detail.details?.kind === "TimedOut" ||
        /^(?:NetworkError|TypeError: Failed to fetch|Failed to fetch|WebSocket.*(?:closed|error)|connection (?:was )?closed)/i.test(message)) {
      return { code: "network" };
    }
    if (isRetryableConflict(e) || isUnresolvedLock(e) || detail.details?.kind === "TransactionConflict" || /^(?:Cannot COMMIT: )?Transaction conflict\b/i.test(message)) {
      return { code: "stale" };
    }
    if (category === "NotAllowed" || /^(?:IAM error: (?:Not enough permissions|Not allowed)|Not enough permissions|Permission denied)\b/i.test(message)) {
      return { code: surface === "structure" ? "structure-denied" : "write-denied" };
    }
    if (missingFieldRejection(e) !== undefined) return { code: "field-missing" };
    if (category === "Validation" || /^(?:Found .+ for field |Couldn't coerce value for field |Field assertion for |Expected .+ but found )/i.test(message)) {
      return { code: "schema" };
    }
    if (category === "NotFound") return { code: "missing" };
    // 触发器抛错会回滚整条写入，是明确拒绝；原文可能含内部信息，不展示。
    // Internal 可能是提交阶段的错误，结果不确定，仍归 unknown。
    if (category === "Thrown" || category === "AlreadyExists" ||
        /^(?:Error while processing event [^:]+: )?An error occurred: /.test(message)) return { code: "rejected" };
  }
  return { code: "unknown" };
}

const zh = {
  "quota-limit": "没有保存：已达到工作区用量上限。请减少数据，或请管理员检查套餐。",
  "quota-changed": "没有保存：用量规则已变化。请刷新用量后再试。",
  "quota-unavailable": "暂时无法核对用量。请稍后刷新，不要重复提交。",
  "add-field-lapsed": "工作区已到期，当前为只读，无法新增列。",
  "add-field-denied": "只有管理员能加公式列。更改其他表结构也需要管理员权限，请联系工作区管理员。",
  "structure-denied": "没有保存：只有管理员能改表结构。请联系工作区管理员。",
  "write-denied": "没有保存：你没有权限做这项更改。请联系工作区管理员。",
  "cell-conflict": "同一单元格已有更新。请核对当前值，再选择保留还是覆盖。",
  "stale": "没有保存：数据已变化，或另有保存正在进行。请刷新后核对，再提交更改。",
  "schema": "没有保存：填写内容不符合字段要求。请检查必填项、数据类型和格式后再保存。",
  "network": "连接中断或超时，保存结果尚未确认。请等待重连，先核对结果再尝试。",
  "preflight-connection": "连接尚未就绪，本次没有提交。请等待重连后再试。",
  "checking": "连接中断，正在核对原次导入。请等待，不要重新导入。",
  "unconfirmed": "保存结果仍未确认。请先核对原次结果，不要重复提交。",
  "delete-unconfirmed": "已核对，该记录当前不可见，不能确认是否由本次删除。请勿重复提交。",
  "session": "会话已失效。请重新登录，再核对保存结果。",
  "missing": "没有保存：找不到要修改的数据。请刷新后核对记录和权限。",
  "maintenance": "没有保存：工作区暂时停止写入。请等待恢复后再试。",
  "not-submitted": "本次未提交此项更改，请先核对前一项结果。",
  "workbook-archived": "没有保存：此工作簿已移入回收站。请保留你的更改，待管理员恢复后重新核对。",
  "field-in-use": "该字段仍被视图或仪表盘使用。请先解除引用，再删除。",
  "confirm-removal": "删除该字段会清除已有数据。请先预览影响并确认。",
  "field-missing": "没有保存：这张表里没有要写入的字段。请刷新页面后再改；若再次出现，请联系支持。",
  "rejected": "没有保存：数据库拒绝了这项更改。请刷新后核对数据；若再次出现，请联系支持。",
  "unknown": "未能确认保存。请先刷新核对结果；若再次出现，请联系支持。",
} satisfies Record<FixedIssueCode, string>;

const en = {
  "quota-limit": "Not saved: the workspace reached a usage limit. Reduce usage or ask an admin to check the plan.",
  "quota-changed": "Not saved: the usage policy changed. Refresh usage before trying again.",
  "quota-unavailable": "Usage could not be verified. Refresh later, without resubmitting.",
  "add-field-lapsed": "This workspace has expired and is read-only. You cannot add columns.",
  "add-field-denied": "Only workspace admins can add formula columns or change table structure. Ask a workspace admin.",
  "structure-denied": "Not saved: only workspace admins can change table structure. Ask a workspace admin.",
  "write-denied": "Not saved: you do not have permission to make this change. Ask a workspace admin.",
  "cell-conflict": "Someone changed the same cell. Check the current value before choosing which to keep.",
  "stale": "Not saved: the data changed or another save is in progress. Refresh and check before submitting again.",
  "schema": "Not saved: a value does not meet its field requirements. Check required values, types, and formats before saving.",
  "network": "The connection was interrupted or timed out, so the save is unconfirmed. Reconnect and check the result before trying again.",
  "preflight-connection": "The connection is not ready. Nothing was submitted. Try after it reconnects.",
  "checking": "The connection was interrupted. Checking the original import; do not import again.",
  "unconfirmed": "The save is still unconfirmed. Check the original result without resubmitting.",
  "delete-unconfirmed": "Checked: this record is currently not visible. The original deletion could not be confirmed. Do not submit it again.",
  "session": "The session expired. Sign in again and check the result.",
  "missing": "Not saved: the data could not be found. Refresh to check the record and your access.",
  "maintenance": "Not saved: workspace writes are temporarily paused. Try again after they resume.",
  "not-submitted": "This change was not submitted. Check the preceding result first.",
  "workbook-archived": "Not saved: this workbook is in the trash. Keep your changes and check again after an admin restores it.",
  "field-in-use": "A view or dashboard still uses this field. Remove those references first.",
  "confirm-removal": "Deleting the field removes existing data. Review and confirm before deleting.",
  "field-missing": "Not saved: this table does not have a field the change needs. Refresh the page and try again; contact support if this recurs.",
  "rejected": "Not saved: the database refused this change. Refresh and check the data; contact support if this recurs.",
  "unknown": "The save could not be confirmed. Refresh to check the result; contact support if this recurs.",
} satisfies Record<FixedIssueCode, string>;

export function writeIssueText(issue: WriteIssue, locale: "zh" | "en"): string {
  const { savedRows, ...rest } = issue;
  if (savedRows) {
    const reason = writeIssueText(rest, locale);
    return locale === "en"
      ? `${savedRows.toLocaleString("en-US")} ${savedRows === 1 ? "row was" : "rows were"} saved, but not the whole batch. ${reason}`
      : `已保存 ${savedRows.toLocaleString("zh-CN")} 行，其余未完成。${reason}`;
  }
  if ("limit" in issue && issue.limit === 0) {
    return locale === "en"
      ? "Your plan does not allow adding this item. Keep your existing data and ask an admin to check the plan."
      : "当前套餐不允许新增这类数据。请保留已有数据并联系管理员核对套餐。";
  }
  if (issue.code === "record-limit") {
    const n = issue.limit?.toLocaleString(locale === "zh" ? "zh-CN" : "en-US");
    if (locale === "en") return n
      ? "This table exceeds your plan’s " + n + "-row limit. Remove old rows or ask an admin to change the plan."
      : "This table exceeds the row limit. Remove old rows or ask an admin to check the plan.";
    return n ? "超出当前套餐的单表 " + n + " 行上限。请删除旧数据，或请管理员检查是否需要升级套餐。"
      : "超出单表行数上限。请删除旧数据，或请管理员检查套餐。";
  }
  if (issue.code === "field-limit" || issue.code === "table-limit") {
    const table = issue.code === "table-limit";
    const n = issue.limit?.toLocaleString(locale === "zh" ? "zh-CN" : "en-US");
    if (locale === "en") return "The " + (table ? "workspace table" : "table field") +
      (n ? " limit of " + n : " limit") + " was exceeded. Reduce usage or ask an admin to check the plan.";
    return "超出" + (table ? "工作区表数" : "单表字段数") + "上限" + (n ? "（" + n + "）" : "") +
      "。请整理不再需要的" + (table ? "表格" : "字段") + "，或请管理员检查套餐。";
  }
  return (locale === "en" ? en : zh)[issue.code];
}
