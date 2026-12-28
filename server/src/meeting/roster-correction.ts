import type { RecordId } from "surrealdb";
import { z } from "zod";
import {
  correctionReasonSchema, planResultCorrection, resultCorrectionChangesSchema, ResultCorrectionError,
  type ResultCorrectionOutcome, type ResultCorrectionVersion,
} from "@surreal-ck/shared/roster-result-correction";
import type { FrozenVotingBasis, TallyPoll } from "@surreal-ck/shared/roster-meeting-tally";
import { toIsoDateTimeString } from "../db/surreal-values";
import { HttpError } from "../http-error";
import type { MeetingEvidenceArchive } from "./evidence-archive";
import type { EvidenceJson } from "./evidence-vault";
import { correctionDigest, readArchivedTally, type FixedTally } from "./roster-archived-tally";
import { callRosterGateway, type RosterQuery } from "./roster-gateway";

const baseVersion = z.int().min(1);
export const correctionPreviewSchema = z.strictObject({ baseVersion, changes: resultCorrectionChangesSchema });
export const correctionSubmitSchema = z.strictObject({
  baseVersion, changes: resultCorrectionChangesSchema, reason: correctionReasonSchema,
  /** 预览返回的结果摘要，保证生效的就是确认过的内容。 */
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type CorrectionPreviewInput = z.infer<typeof correctionPreviewSchema>;
export type CorrectionSubmitInput = z.infer<typeof correctionSubmitSchema>;

export type CorrectionRow = {
  version: number; base_digest: string; digest: string; reason: string; outcome: string;
  corrected_by: string; corrected_by_name: string; corrected_at: unknown;
};
export const staleCorrection = () => new HttpError(409, "meeting-correction-stale", "结果已被其他人更正，请刷新后按最新结果重新填写");
export const previewChanged = () => new HttpError(409, "meeting-correction-preview-changed", "更正后的结果与预览不一致，请重新预览并确认");

/** 读取可更正的当前版本。阶段归档、旧归档和没有议题的会议不能更正。 */
export async function readCorrectable(db: RosterQuery, meeting: { id: RecordId; status?: string; archived_at?: unknown; ended_at?: unknown },
  frozen: readonly FrozenVotingBasis[], version: number): Promise<FixedTally> {
  const current = await readArchivedTally(db, meeting, frozen);
  if (!current) throw new HttpError(409, "meeting-correction-not-archived", "会议结束并归档后才能更正结果");
  if ("legacy" in current) {
    throw new HttpError(409, "meeting-correction-unsupported", "这场会议归档时没有保存计票依据，不能逐项更正");
  }
  if (current.version !== version) throw staleCorrection();
  return current;
}

export function planCorrection(current: FixedTally, polls: readonly TallyPoll[], changes: CorrectionPreviewInput["changes"], at: string) {
  if (!polls.length) throw new HttpError(409, "meeting-correction-no-polls", "这场会议没有表决议题，无需更正");
  try {
    const version = current.version + 1;
    const { next, outcome } = planResultCorrection(current, polls, changes, version, at);
    return { version, next, outcome, digest: correctionDigest(next) };
  } catch (error) {
    if (error instanceof ResultCorrectionError) throw new HttpError(400, `meeting-correction-${error.problem.replaceAll("_", "-")}`, error.message);
    throw error;
  }
}

export async function readCorrections(db: RosterQuery, meeting: RecordId): Promise<CorrectionRow[]> {
  const response = await callRosterGateway<CorrectionRow[]>(db, "corrections", { meeting });
  if (response?.status !== 200) throw new HttpError(503, "meeting-archive-unavailable", "会议归档暂不可读取");
  return response.body;
}

export const correctionView = (row: CorrectionRow): ResultCorrectionVersion => ({
  ...JSON.parse(row.outcome) as ResultCorrectionOutcome, version: row.version, reason: row.reason,
  correctedAt: toIsoDateTimeString(row.corrected_at)!, correctedBy: row.corrected_by, correctedByName: row.corrected_by_name,
});

/** 把已提交的更正逐版另存。尚未封存的会议返回 false，由封存流程在完成后补存。 */
export async function saveCorrectionEvidence(evidence: MeetingEvidenceArchive, workspace: string, meeting: string, corrections: readonly CorrectionRow[]) {
  for (const row of corrections) {
    const { version: _version, ...correction } = correctionView(row);
    const saved = await evidence.recordCorrection(workspace, meeting, row.version, row.digest,
      JSON.parse(JSON.stringify({ ...correction, basedOnVersion: row.version - 1, baseDigest: row.base_digest })) as EvidenceJson);
    if (!saved) return false;
  }
  return true;
}
