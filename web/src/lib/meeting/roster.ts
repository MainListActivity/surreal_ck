import type { MeetingSfuCredentials, RosterMeetingFocus } from "@surreal-ck/shared";
import type { RosterBallot, RosterPoll } from "./roster-polls";

const publicBase = "/api/meeting/roster";

type CheckMode = "suffix4" | "full";
export type RosterInvitation = { pass: string; checkLabel: string; checkMode?: CheckMode };
export type RosterStatementKind = "question" | "statement";
export type RosterStatement = {
  id: string;
  kind: RosterStatementKind;
  content: string;
  attendee_name: string;
  identity_hint: string;
  created_at: string;
};

const PENDING_INVITATION_KEY = "roster-meeting-pending-invitation";
const invitationKeyForMeeting = (meetingId: string) => `roster-meeting-invitation:${meetingId}`;

export function saveRosterInvitation(
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined,
  invitation: RosterInvitation,
  meetingId?: string,
): void {
  if (!storage || !invitation.pass) return;
  try {
    const serialized = JSON.stringify(invitation);
    if (meetingId) {
      storage.setItem(invitationKeyForMeeting(meetingId), serialized);
      storage.removeItem(PENDING_INVITATION_KEY);
    } else {
      storage.setItem(PENDING_INVITATION_KEY, serialized);
    }
  } catch {
    // 禁用存储时保持内存态即可。
  }
}

export function restoreRosterInvitation(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined,
  parsed: RosterInvitation,
  meetingId?: string,
): RosterInvitation {
  if (parsed.pass) {
    saveRosterInvitation(storage, parsed);
    return parsed;
  }
  if (!storage) return parsed;
  const readStored = (key: string): RosterInvitation | null => {
    try {
      const raw = storage.getItem(key);
      if (!raw) return null;
      const data = JSON.parse(raw) as Partial<RosterInvitation>;
      if (typeof data?.pass !== "string" || !data.pass) return null;
      return {
        pass: data.pass,
        checkLabel: typeof data.checkLabel === "string" ? data.checkLabel : "",
        checkMode: data.checkMode === "suffix4" || data.checkMode === "full" ? data.checkMode : undefined,
      };
    } catch {
      return null;
    }
  };
  if (meetingId) {
    const scoped = readStored(invitationKeyForMeeting(meetingId));
    if (scoped) return scoped;
  }
  return readStored(PENDING_INVITATION_KEY) ?? parsed;
}

export function clearRosterInvitation(
  storage: Pick<Storage, "removeItem"> | undefined,
  meetingId?: string,
): void {
  if (!storage) return;
  try {
    storage.removeItem(PENDING_INVITATION_KEY);
    if (meetingId) storage.removeItem(invitationKeyForMeeting(meetingId));
  } catch {
    // 忽略存储异常。
  }
}

export function parseRosterInvitation(hash: string): RosterInvitation {
  const fragment = new URLSearchParams(hash.slice(1));
  const mode = fragment.get("check_mode");
  return {
    pass: fragment.get("pass") ?? "",
    checkLabel: fragment.get("check_label") ?? "",
    checkMode: mode === "suffix4" || mode === "full" ? mode : undefined,
  };
}

export function rosterCheckLabel(label: string, mode?: CheckMode): string {
  if (!mode) return label || "名册校对（如有要求）";
  const field = label || "名册校对";
  const hint = mode === "suffix4" ? "后四位" : "完整内容";
  return field.endsWith(hint) || field.endsWith(`（${hint}）`) ? field : `${field}（${hint}）`;
}

export type RosterSession = {
  readonly meetingId: string;
  state: "waiting" | "admitted" | "replaced" | "kicked" | "revoked" | "rejected";
  title: string;
  name: string;
  check_label?: string;
  focus?: RosterMeetingFocus;
  ended?: boolean;
  canReadReceipt?: boolean;
  recording?: boolean;
  polls?: RosterPoll[];
};

export class RosterRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export function rosterExitMessage(state: RosterSession["state"]): string {
  if (state === "replaced") return "您的参会凭证已在其他设备登录，本端已下线";
  if (state === "rejected") return "主持人已拒绝您的入场请求";
  if (state === "kicked" || state === "revoked") return "您已被移出会议";
  return "";
}

export function rosterVerifyMessage(error: unknown): string {
  const status = error instanceof RosterRequestError ? error.status : undefined;
  if (status === 429) return "尝试次数过多，请稍后再试";
  if (status === 409) return "此参会凭证已有活动会话";
  if (status === 423) return "会议已锁定，暂不接受新入场";
  if (status === 401) return "无法验证参会凭证";
  return "名册会议服务暂不可用，请稍后再试";
}

export function rosterErrorText(error: unknown, fallback: string): string {
  return error instanceof RosterRequestError && error.status < 500 && /\p{Script=Han}/u.test(error.message) ? error.message : fallback;
}

export async function rosterRequest(path: string, options: {
  method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; token?: string; fetcher?: typeof fetch;
  credentials?: "same-origin" | "include"; streaming?: boolean; meetingId?: string; signal?: AbortSignal;
} = {}): Promise<Response> {
  options.signal?.throwIfAborted();
  const { method = "GET", body, token, fetcher = fetch, credentials = "same-origin", meetingId } = options;
  const controller = options.streaming ? new AbortController() : undefined;
  const timeout = controller && setTimeout(() => controller.abort(), 10_000);
  const deadline = controller?.signal ?? AbortSignal.timeout(10_000);
  const response = await fetcher(path, {
    method, credentials: token ? "omit" : credentials, cache: "no-store",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(meetingId ? { "X-Roster-Meeting": encodeURIComponent(meetingId) } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
  }).finally(() => clearTimeout(timeout));
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
    throw new RosterRequestError(response.status, data?.error?.message ?? "名册会议请求失败", data?.error?.code);
  }
  return response;
}

export function createPublicRosterApi(fetcher?: typeof fetch, initialMeetingId?: string) {
  let meetingId = initialMeetingId;
  function requireMeetingId(): string {
    if (!meetingId) throw new RosterRequestError(401, "请先核验本场参会凭证");
    return meetingId;
  }
  async function request<T extends { readonly meetingId: string }>(
    operation: string, { method, body, query = "", signal }: { method?: "POST"; body?: unknown; query?: string; signal?: AbortSignal } = {},
  ): Promise<T> {
    const scope = operation === "verify" ? undefined : operation === "session" ? meetingId : requireMeetingId();
    const response = await rosterRequest(`${publicBase}/${operation}${query}`, { method, body, fetcher, meetingId: scope, signal });
    const data = await response.json() as T;
    if (typeof data?.meetingId !== "string" || !data.meetingId || (meetingId && meetingId !== data.meetingId)) {
      throw new RosterRequestError(409, "会议响应与本标签页不一致，请稍后重试");
    }
    meetingId ??= data.meetingId;
    return data;
  }
  const pollPath = (poll: string) => `polls/${encodeURIComponent(poll)}`;
  return {
    verify: (pass: string, code: string, check?: string, turnstileToken?: string) =>
      request<RosterSession>("verify", { method: "POST", body: { pass, code, check, turnstileToken } }),
    session: ({ includePolls = false, signal }: { includePolls?: boolean; signal?: AbortSignal } = {}) =>
      request<RosterSession>("session", { query: includePolls ? "?include=polls" : "", signal }),
    streamToken: (signal?: AbortSignal) =>
      request<{ readonly meetingId: string; streamToken: string; expiresInSec: number }>("stream-token", { method: "POST", signal }),
    credentials: (consent = false) => request<MeetingSfuCredentials & { readonly meetingId: string }>(
      "credentials", { method: "POST", body: consent ? { consent } : undefined },
    ),
    raiseHand: async () => rosterRequest(`${publicBase}/raise-hand`, { method: "POST", fetcher, meetingId: requireMeetingId() }),
    polls: async () => (await request<{ readonly meetingId: string; polls: RosterPoll[] }>("polls")).polls,
    vote: (poll: string, input: { option: string; note?: string; requestId?: string }) =>
      request<RosterBallot & { readonly meetingId: string }>(`${pollPath(poll)}/vote`, { method: "POST", body: input }),
    receipt: async (poll: string) =>
      (await rosterRequest(`${publicBase}/${pollPath(poll)}/receipt.pdf`, { fetcher, credentials: "include", meetingId: requireMeetingId() })).blob(),
    statements: async () =>
      (await request<{ readonly meetingId: string; statements: RosterStatement[] }>("statements")).statements,
    submitStatement: (input: { kind: RosterStatementKind; content: string; requestId?: string }) =>
      request<{ readonly meetingId: string; statement: RosterStatement }>("statements", { method: "POST", body: input }),
  };
}
