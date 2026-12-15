import type { MeetingSnapshot } from "../../src/lib/meeting/rpc";

export function createMeetingV1Connection() {
  return {
    async query(sql: string, bindings: Record<string, unknown> = {}) {
      if (sql.includes("meeting_capability")) return "local";
      if (["meeting_create", "meeting_join", "meeting_snapshot", "meeting_renew"].some((op) => sql.includes(op))) {
        const now = Math.floor(Date.now() / 1000);
        const joinId = String(bindings.join_id ?? bindings.nonce);
        return {
          workspace: "local",
          room: { id: "room:local", code: "LOCAL", host: "user:host", status: "open", version: 1, expires_unix: now + 300 },
          local_join: joinId,
          members: [{ member: "user:tester", join_id: joinId, lease_expires_unix: now + 300 }],
          server_unix: now,
          offers: [],
          answers: [],
        } satisfies MeetingSnapshot;
      }
      return [];
    },
    async close() {},
  };
}
