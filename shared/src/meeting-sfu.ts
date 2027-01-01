export const LEGACY_MEETING_MESH_LIMIT = 4;
export const PRIVATE_MEETING_MAX_SEATS = 30;
export const MEETING_SFU_SIGNAL_PATH = "/api/meeting/sfu/signal";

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
  url: string;
  token: string;
  role: MeetingSfuRole;
  leaseExpiresAt: number;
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
