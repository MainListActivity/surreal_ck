export function isFutureMeeting(scheduledAt: string | undefined, now: number): boolean {
  return scheduledAt !== undefined && Date.parse(scheduledAt) > now;
}

type DisplayMeeting = {
  status: "open" | "closed";
  settlement_pending?: boolean;
  scheduled_at?: string;
  ends_at?: string | null;
  room_id?: string;
};

export function rosterDisplayStatus(meeting: DisplayMeeting, now: number) {
  if (meeting.settlement_pending) return "sealing" as const;
  if (meeting.status === "closed") return "ended" as const;
  if (meeting.ends_at && Date.parse(meeting.ends_at) <= now) return "entryClosed" as const;
  if (isFutureMeeting(meeting.scheduled_at, now)) return meeting.room_id ? "earlyRoom" as const : "scheduled" as const;
  return "open" as const;
}
