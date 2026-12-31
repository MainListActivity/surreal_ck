import type { MeetingSnapshot } from "../../src/lib/meeting/rpc";

type MeetingConnection = ReturnType<typeof import("../../src/lib/meeting/v1-connection").createMeetingV1Connection>;

export function createMeetingV1Connection() {
  return {
    // 视口用例使用始终在线的内存连接，不产生网络恢复事件。
    exitRequest() { return undefined; },
    onReconnect(_callback: () => void) {},
    async query(sql: string, bindings: Record<string, unknown> = {}) {
      if (sql.includes("meeting_capability")) return "local";
      if (["meeting_create", "meeting_join", "meeting_snapshot", "meeting_renew"].some((op) => sql.includes(op)) || sql.includes("fn::meeting_call('renew',")) {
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
  } satisfies Record<keyof MeetingConnection, unknown> & Pick<MeetingConnection, "onReconnect" | "close">;
}
