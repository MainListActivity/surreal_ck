import type { ArchivedTallyBasis, FrozenVotingBasis } from "@surreal-ck/shared/roster-meeting-tally";
import type { ResultCorrectionChanges, ResultCorrectionPreview, ResultCorrectionVersion } from "@surreal-ck/shared/roster-result-correction";
import { meetingRuntime } from "../i18n/meeting-runtime";
import type { MeetingSfuRoom, RosterMeetingCommand, RosterMeetingModeration } from "@surreal-ck/shared";
import { refresh } from "../auth";
import type { Locale } from "../i18n/locale";
import { RosterRequestError, rosterRequest, type RosterStatement } from "./roster";
import type { RosterArchiveConfig, RosterArchiveSheets } from "./roster-archive";
import type { RosterPollInput, RosterPollResult } from "./roster-polls";

export type RosterMeetingInput = {
  title: string; scheduled_at: string; creation_zone?: string; sheet_id: string; preset_key?: string;
  display_field?: string; check_field?: string; check_label?: string; check_mode?: "full" | "suffix4";
  admission?: "direct" | "waiting"; concurrency?: "replace" | "reject";
};
export type RosterMeeting = Omit<RosterMeetingInput, "admission" | "concurrency"> & {
  id: string; status: "open" | "closed"; settlement_pending?: boolean; ends_at?: string | null; room_id?: string; corrected_at?: string; admission: "direct" | "waiting"; concurrency: "replace" | "reject";
};
export type RosterPass = {
  id: string; row_id: string; status: "active" | "revoked"; opened_at?: string;
  expires_at: string | null; failure_count: number; locked_until: string | null;
  lease_state?: "waiting" | "admitted" | "kicked"; generation: number; identityHint?: string;
};
export type RosterWaiting = { id: string; name: string; generation: number; identityHint?: string };
export type RosterAdminModeration = RosterMeetingModeration & { room_id: string };
export type RosterLiveState = {
  status: RosterMeeting["status"]; settlement_pending?: boolean; room_id: string | null;
  passes: RosterPass[]; waiting: RosterWaiting[]; moderation: RosterAdminModeration | null; polls: RosterPollResult[];
  statements?: RosterStatement[];
};
export type EvidenceStatus = { root: string; sealedAt: string; retainUntil: string; backupReminder: boolean };

export function createRosterAdminApi(slug: string, getToken: () => Promise<string | null> = refresh, fetcher?: typeof fetch) {
  const base = `/api/workspaces/${encodeURIComponent(slug)}/roster-meetings`;
  const meetingPath = (id: string) => `/${encodeURIComponent(id)}`;
  const passPath = (meeting: string, id: string) => `${meetingPath(meeting)}/passes/${encodeURIComponent(id)}`;
  async function request(path: string, method?: "POST" | "PUT" | "DELETE", body?: unknown, streaming?: boolean, signal?: AbortSignal, language?: Locale) {
    const token = await getToken();
    if (!token) throw new RosterRequestError(401, meetingRuntime().manageSignIn);
    return rosterRequest(base + path, { token, method, body, fetcher, streaming, signal, language });
  }
  async function json<T>(path: string, method?: "POST", body?: unknown, signal?: AbortSignal) {
    return (await request(path, method, body, undefined, signal)).json() as Promise<T>;
  }
  async function invitationsCsv(path: string, body: { row_ids: string[] } | { row_id: string }, language: Locale): Promise<Blob> {
    // 直接保留服务端生成的 CSV、身份尾号与 UTF-8 BOM。
    return (await request(path, "POST", body, undefined, undefined, language)).blob();
  }
  async function moderation(id: string, command?: RosterMeetingCommand) {
    try {
      return await json<RosterAdminModeration>(`${meetingPath(id)}/moderation`, command ? "POST" : undefined, command);
    } catch (cause) {
      if (cause instanceof RosterRequestError && cause.status === 409 && cause.code === "meeting-roster-room-unavailable") return null;
      throw cause;
    }
  }
  return {
    list: async () => (await json<{ meetings: RosterMeeting[] }>("")).meetings,
    create: (input: RosterMeetingInput) => json<RosterMeeting>("", "POST", input),
    liveState: (id: string, signal?: AbortSignal) => json<RosterLiveState>(`${meetingPath(id)}/live-state`, undefined, undefined, signal),
    streamPath: (id: string) => `${base}${meetingPath(id)}/stream`,
    streamToken: (id: string, signal?: AbortSignal) => json<{ streamToken: string; expiresInSec: number }>(
      `${meetingPath(id)}/stream-token`, "POST", undefined, signal,
    ),
    passes: async (id: string) => (await json<{ passes: RosterPass[] }>(`${meetingPath(id)}/passes`)).passes,
    issue: (id: string, row_ids: string[], language: Locale = "zh") => invitationsCsv(`${meetingPath(id)}/passes`, { row_ids }, language),
    reissue: (id: string, row_id: string, language: Locale = "zh") => invitationsCsv(`${meetingPath(id)}/passes/reissue`, { row_id }, language),
    revoke: (id: string, pass: string) => request(passPath(id, pass), "DELETE"),
    start: (id: string) => json<MeetingSfuRoom>(`${meetingPath(id)}/start`, "POST"),
    end: async (id: string): Promise<"processing" | "closed"> => {
      const response = await request(`${meetingPath(id)}/end`, "POST");
      if (response.status === 204) return "closed";
      if (response.status === 202 && (await response.json() as { status?: string }).status === "processing") return "processing";
      throw new RosterRequestError(503, meetingRuntime().rosterRequest);
    },
    polls: async (id: string) => (await json<{ polls: RosterPollResult[] }>(`${meetingPath(id)}/polls`)).polls,
    createPoll: (id: string, input: RosterPollInput) => request(`${meetingPath(id)}/polls`, "POST", input),
    votingBasis: (id: string) => json<{ frozen: FrozenVotingBasis[]; archived?: ArchivedTallyBasis }>(`${meetingPath(id)}/voting-basis`),
    corrections: async (id: string) => (await json<{ versions: ResultCorrectionVersion[] }>(`${meetingPath(id)}/corrections`)).versions,
    correctionEvidence: async (id: string, version: number) => (await request(`${meetingPath(id)}/corrections/${version}/evidence`)).blob(),
    previewCorrection: (id: string, baseVersion: number, changes: ResultCorrectionChanges) =>
      json<ResultCorrectionPreview>(`${meetingPath(id)}/corrections/preview`, "POST", { baseVersion, changes }),
    correctResult: (id: string, input: { baseVersion: number; changes: ResultCorrectionChanges; reason: string; digest: string }) =>
      json<{ version: number; correctedAt: string }>(`${meetingPath(id)}/corrections`, "POST", input),
    archiveConfig: (id: string) => json<RosterArchiveConfig>(`${meetingPath(id)}/archive-config`),
    provisionArchive: (id: string, weightField?: string, language?: Locale) =>
      json<RosterArchiveConfig & { createdCount: number }>(`${meetingPath(id)}/archive-config`, "POST", { weightField, language }),
    saveArchiveConfig: (id: string, input: RosterArchiveSheets & { weightField?: string }) =>
      request(`${meetingPath(id)}/archive-config`, "PUT", input),
    archive: (id: string) => json<RosterArchiveSheets>(`${meetingPath(id)}/archive`, "POST"),
    statements: async (id: string) => (await json<{ statements: RosterStatement[] }>(`${meetingPath(id)}/statements`)).statements,
    evidenceStatus: (id: string) => json<EvidenceStatus>(`${meetingPath(id)}/evidence/status`),
    finalizeEvidence: (id: string) => request(`${meetingPath(id)}/evidence/finalize`, "POST"),
    confirmDeletion: (id: string) => json<{ confirmation: string }>(`${meetingPath(id)}/evidence/delete-confirmation`, "POST"),
    deleteEvidence: (id: string, confirmation?: string) => request(`${meetingPath(id)}/evidence/delete`, "POST", { confirmation }),
    downloadEvidence: async (id: string, signal?: AbortSignal) => {
      const path = `${meetingPath(id)}/evidence`;
      const { url } = await json<{ url: string }>(`${path}/grant`, "POST", undefined, signal);
      const origin = "https://meeting.invalid";
      const grant = typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? new URL(url, origin) : null;
      if (grant?.origin !== origin || grant.pathname !== `${base}${path}/download` || !grant.search || grant.hash) {
        throw new Error(meetingRuntime().invalidDownload);
      }
      return request(`${path}/download${grant.search}`, undefined, undefined, true, signal);
    },
    moderation: (id: string) => moderation(id),
    moderate: (id: string, command: RosterMeetingCommand) => moderation(id, command),
    waiting: async (id: string) => (await json<{ waiting: RosterWaiting[] }>(`${meetingPath(id)}/waiting`)).waiting,
    decide: (id: string, pass: string, generation: number, action: "admit" | "reject" | "kick") =>
      request(`${passPath(id, pass)}/${action}`, "POST", { generation }),
  };
}
