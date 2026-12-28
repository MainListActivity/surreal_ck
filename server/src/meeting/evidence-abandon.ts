import { HttpError } from "../http-error";
import type { EvidenceJob, EvidenceJobAbandonCheck } from "./evidence-jobs";

/** 查询工作区索引里是否还有这个库：true=存在，false=确认已删除。查询失败须抛错。 */
export type WorkspaceExists = (database: string) => Promise<boolean>;

/**
 * 会议存证封存的永久失败判定（2026-12-03：已删除测试工作区留下的 4 个任务每 30 秒重试、永不成功）。
 * - 名册网关回报会议或名册记录不存在：会议已被删除，无法封存。
 * - 工作区索引确认该库已不存在：工作区已删除。
 * 其余情况（包括会话暂不可用、查询本身失败）都按临时失败继续重试。
 */
export function evidenceAbandonReason(workspaceExists: WorkspaceExists): EvidenceJobAbandonCheck {
  return async (job: EvidenceJob, error: unknown) => {
    if (error instanceof HttpError && error.code === "meeting-roster-not-found") return "meeting-not-found";
    if (!(await workspaceExists(job.workspace))) return "workspace-deleted";
    return null;
  };
}

/** 封存队列可能比工作区活得久。先读系统索引，再允许打开业务库。 */
export function guardEvidenceWorkspace(exists: WorkspaceExists, finalize: (job: EvidenceJob) => Promise<void>) {
  return async (job: EvidenceJob) => {
    if (!await exists(job.workspace)) throw new Error("workspace-deleted");
    await finalize(job);
  };
}
