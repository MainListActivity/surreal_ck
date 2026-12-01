import type { MeetingSfuCredentials } from "./meeting-sfu";

export const ROSTER_STREAM_HEARTBEAT_MS = 25_000;
export const ROSTER_STREAM_AUTH_CLOSE = { 401: 4401, 403: 4403, 404: 4404 } as const;

export type RosterStreamCommand =
  | { type: "refresh" }
  | { type: "renew-media"; id: number; consent: boolean };

export type RosterStreamMediaFrame =
  | { type: "media"; id: number; credentials: MeetingSfuCredentials }
  | { type: "media-error"; id: number; status: number; code?: string; message?: string };
