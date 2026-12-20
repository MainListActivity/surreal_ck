import { readWorkbooks, type InitialWorkbooks } from "./initial-workbooks";
import { workbookWriteZh } from "./i18n/workbook-write.zh";
import { currentLocale } from "./i18n/locale";
import { workbookWriteEn } from "./i18n/workbook-write.en";
import { CallTerminatedError } from "surrealdb";
import type { RecordIdString } from "@surreal-ck/shared/dto";
import type { SurrealConn } from "./surreal";
import type { WorkbooksDeps, WorkbookRow, WorkbooksState } from "./workbooks";
import { describeLoadError } from "./workbook-data";

/** 把 `workbook` 记录裁成展示用 {@link WorkbookRow}（剔系统字段，规范化 key）。 */
export function recordToWorkbook(rec: Record<string, unknown>): WorkbookRow {
  return {
    id: String(rec.id) as RecordIdString,
    name: typeof rec.name === "string" ? rec.name : "",
    templateRef: rec.template != null ? (String(rec.template) as RecordIdString) : undefined,
    updatedAt: typeof rec.updated_at === "string" ? rec.updated_at : undefined,
    createdBy: rec.created_by || rec.owner_user ? String(rec.created_by ?? rec.owner_user) : undefined,
    lifecycle: rec.lifecycle === "trash" ? "trash" : rec.lifecycle === "active" ? "active" : undefined,
    trashExpiresAt: typeof rec.trash_expires_at === "string" ? rec.trash_expires_at : undefined,
  };
}

function workbookCopy() {
  return currentLocale.current === "en" ? workbookWriteEn : workbookWriteZh;
}

/** 纯过滤：按 name 大小写不敏感匹配；空 query 返回全部。 */
export function filterWorkbooksByQuery(workbooks: WorkbookRow[], query: string): WorkbookRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return workbooks;
  return workbooks.filter((wb) => wb.name.toLowerCase().includes(q));
}

export function createWorkbookList(deps: WorkbooksDeps) {
  const state: WorkbooksState = {
    loading: false,
    error: null,
    importError: null,
    writeIssue: null,
    workbooks: [],
    trashWorkbooks: [],
  };

  let issueConn: SurrealConn | undefined;
  function trackIssueScope(): void {
    let connection: SurrealConn | undefined;
    try { connection = deps.getConn(); } catch { /* workspace not ready */ }
    if (connection !== issueConn) state.writeIssue = null;
    issueConn = connection;
  }

  function emit(): void {
    deps.onChange?.({
      loading: state.loading,
      error: state.error,
      importError: state.importError,
      writeIssue: state.writeIssue,
      workbooks: state.workbooks,
      trashWorkbooks: state.trashWorkbooks,
    });
  }

  let loadRevision = 0;
  async function load(initial?: InitialWorkbooks): Promise<void> {
    const revision = ++loadRevision;
    trackIssueScope();
    state.loading = true;
    state.error = null;
    emit();
    try {
      const conn = deps.getConn();
      const early = initial && await initial(conn);
      if (revision !== loadRevision || (initial && conn !== deps.getConn())) return;
      const records = early ?? await readWorkbooks(conn);
      if (revision !== loadRevision || (initial && conn !== deps.getConn())) return;
      state.workbooks = records.map(recordToWorkbook).filter((workbook) => workbook.lifecycle !== "trash");
    } catch (err) {
      if (revision !== loadRevision) return;
      // 连接终止发生在页面卸载/重连交错中（未登录首访跳转登录页是常态路径）：
      // 在途查询随连接关闭而终止不是加载失败，不进 console 噪声；错误态照常落，
      // 真在会话中途断连时界面仍如实呈现。
      if (!(err instanceof CallTerminatedError)) {
        console.error(workbookCopy().listFailed, err);
      }
      state.error = describeLoadError(err);
    } finally {
      if (revision === loadRevision) {
        state.loading = false;
        emit();
      }
    }
  }

  /** 只清导入向导自己的错误；列表 / 重命名等页面错误保持不变。 */
  function clearImportError(): void {
    if (state.importError === null) return;
    state.importError = null;
    emit();
  }

  return { state, load, emit, trackIssueScope, clearImportError };
}
