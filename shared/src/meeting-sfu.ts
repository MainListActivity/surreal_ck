import type { MeetingIceServersResponse } from "./meeting-ice";

export const LEGACY_MEETING_MESH_LIMIT = 4;
export const PRIVATE_MEETING_MAX_SEATS = 30;
export const MEETING_SFU_SIGNAL_PATH = "/api/meeting/sfu/signal";
/** A server-signed publication-generation attribute; a notice never authorizes publication. */
export const MEETING_SFU_PUBLICATION_EPOCH = "ck.publicationEpoch";
export const MEETING_SFU_PUBLICATION_NOTICE = "ck.publicationAllowed";

export type MeetingSfuRole = "host" | "speaker" | "listener" | "cohost";
export type MeetingMode = "daily" | "controlled";

export function selectMeetingTopology(mode: MeetingMode, seats: number, large = false): "mesh" | "sfu" {
  return mode === "controlled" || large || seats > LEGACY_MEETING_MESH_LIMIT ? "sfu" : "mesh";
}

export type MeetingSfuRoom = {
  id: string;
  seats: number;
  expiresAt: number;
  topology: "sfu";
};

export type MeetingSfuCredentials = {
  ice?: MeetingIceServersResponse;
  url: string;
  token: string;
  role: MeetingSfuRole;
  leaseExpiresAt: number;
  /** Negative confirmation for local mute only. Never authorizes a microphone. */
  rosterSpeaking?: boolean;
  /** Present for a speaker re-authorized after a confirmed stop; bound to the freshly signed grant. */
  publicationEpoch?: number;
  /** 房间经服务重启收养恢复的时间（毫秒）；转写在重启窗口内的片段未持久，客户端应提示。 */
  recoveredAt?: number;
};

export type MeetingSfuParticipant = {
  id: string;
  memberSubject: string;
  name: string;
  role: MeetingSfuRole;
  revoked: boolean;
  /** 主持人停止发布的实际处理状态；未落盘与上游未确认均不是完成。 */
  publicationStop?: "pending" | "confirmed" | "unpersisted";
  /** Same seat's durable publication revision; absent on legacy untouched seats. */
  publicationEpoch?: number;
};

export type RosterMeetingFocus = "auto" | "speaker" | "screen";
export type RosterMeetingModeration = {
  locked: boolean;
  focus: RosterMeetingFocus;
  participants: { id: string; pass: string; name: string; raisedAt?: number; speaking: boolean }[];
};
export type RosterMeetingCommand =
  | { action: "lock"; locked: boolean }
  | { action: "focus"; focus: RosterMeetingFocus }
  | { action: "allow" | "withdraw"; identity: string }
  | { action: "mute-all" };
