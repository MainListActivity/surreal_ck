import { meetingZh } from "../i18n/meeting.zh";
import { meetingRuntime } from "../i18n/meeting-runtime";
import type { MeetingSfuCredentials, RosterMeetingFocus } from "@surreal-ck/shared";
import type { VoterStanding } from "@surreal-ck/shared/roster-meeting-voting";
import type { Locale } from "../i18n/locale";
import type { RosterBallot, RosterPoll } from "./roster-polls";

const publicBase = "/api/meeting/roster";
const ROSTER_REQUEST_TIMEOUT_MS = 25_000;

type CheckMode = "suffix4" | "full";
export type RosterInvitation = { pass: string; checkLabel: string; checkMode?: CheckMode };
type RestoredRosterInvitation = RosterInvitation & { slot?: string; meetingId?: string };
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
const TAB_MEETING_KEY = "roster-meeting-id";
const invitationKeyForMeeting = (meetingId: string) => `roster-meeting-invitation:${meetingId}`;

/** FNV-1a 摘要仅用于选取 Cookie，凭证校验仍由服务端签名会话完成。 */
export function rosterPassSlot(pass: string): string | undefined {
  if (!pass) return undefined;
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(pass)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0").slice(-12);
}

export function saveRosterInvitation(
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined,
  invitation: RosterInvitation,
  meetingId?: string,
): void {
  if (!storage) return;
  try {
    const { pass, checkLabel, checkMode } = invitation;
    const serialized = JSON.stringify({ pass, checkLabel, checkMode, slot: rosterPassSlot(pass), meetingId });
    if (meetingId) {
      if (pass) storage.setItem(invitationKeyForMeeting(meetingId), serialized);
      storage.setItem(TAB_MEETING_KEY, meetingId);
      storage.removeItem(PENDING_INVITATION_KEY);
    } else if (pass) {
      storage.setItem(PENDING_INVITATION_KEY, serialized);
    }
  } catch {
    // 禁用存储时保持内存态即可。
  }
}

export function restoreRosterInvitation(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined,
  parsed: RosterInvitation,
): RestoredRosterInvitation {
  const readStored = (key: string, meetingId?: string): RestoredRosterInvitation | undefined => {
    try {
      const raw = storage?.getItem(key);
      if (!raw) return;
      const data = JSON.parse(raw) as Partial<RestoredRosterInvitation>;
      if (typeof data?.pass !== "string" || !data.pass) return;
      const slot = rosterPassSlot(data.pass);
      return {
        pass: data.pass,
        slot,
        meetingId: data.meetingId === meetingId && data.slot === slot ? meetingId : undefined,
        checkLabel: typeof data.checkLabel === "string" ? data.checkLabel : "",
        checkMode: data.checkMode === "suffix4" || data.checkMode === "full" ? data.checkMode : undefined,
      };
    } catch {
      return undefined;
    }
  };
  let meetingId: string | undefined;
  try { meetingId = storage?.getItem(TAB_MEETING_KEY) || undefined; }
  catch { /* 禁用存储时仅使用链接中的凭证。 */ }
  const scoped = meetingId ? readStored(invitationKeyForMeeting(meetingId), meetingId) : undefined;
  if (parsed.pass) {
    const slot = rosterPassSlot(parsed.pass);
    const matchedMeetingId = scoped?.pass === parsed.pass && scoped.slot === slot ? scoped.meetingId : undefined;
    saveRosterInvitation(storage, parsed, matchedMeetingId);
    return { ...parsed, slot, meetingId: matchedMeetingId };
  }
  return readStored(PENDING_INVITATION_KEY) ?? scoped ?? { ...parsed, meetingId };
}

export function clearRosterInvitation(
  storage: Pick<Storage, "removeItem"> | undefined,
  meetingId?: string,
): void {
  if (!storage) return;
  try {
    storage.removeItem(PENDING_INVITATION_KEY);
    storage.removeItem(TAB_MEETING_KEY);
    if (meetingId) storage.removeItem(invitationKeyForMeeting(meetingId));
  } catch {
    // 忽略存储异常。
  }
}

export { parseRosterInvitation } from "./roster-invitation";

export function rosterCheckLabel(label: string, mode?: CheckMode): string {
  if (!mode) return label || meetingZh.feedback.rosterCheck.optional;
  const field = label || meetingZh.feedback.rosterCheck.field;
  const hint = mode === "suffix4" ? meetingRuntime("zh").suffix : meetingRuntime("zh").full;
  return field.endsWith(hint) || field.endsWith(`（${hint}）`) ? field : `${field}（${hint}）`;
}

export type MeetingVoterStanding = VoterStanding | (Pick<VoterStanding, "votingWeight" | "groupSummary"> & {
  modeLabel: string;
  summaryText: string;
});

export type RosterSession = {
  readonly meetingId: string;
  state: "waiting" | "admitted" | "replaced" | "kicked" | "revoked" | "rejected";
  title: string;
  name: string;
  identityHint?: string;
  check_label?: string;
  focus?: RosterMeetingFocus;
  ended?: boolean;
  canReadReceipt?: boolean;
  recording?: boolean;
  recordingInterrupted?: boolean;
  voterStanding?: MeetingVoterStanding;
  /** 主持人开启了 AI 实时转写。 */
  transcribing?: boolean;
  /** 转写服务暂时中断（自动恢复后补转写最近约 60 秒）。 */
  transcriptionPaused?: boolean;
  polls?: RosterPoll[];
};

export type RosterPassStatus = {
  status: "open" | "closed" | "revoked" | "invalid";
  title?: string;
  scheduledAt?: string;
  message?: string;
};

export class RosterRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export function rosterExitMessage(state: RosterSession["state"]): string {
  if (state === "replaced") return meetingZh.feedback.roster.replaced;
  if (state === "rejected") return meetingZh.feedback.roster.rejected;
  if (state === "kicked" || state === "revoked") return meetingZh.feedback.roster.removed;
  return "";
}

export function rosterVerifyMessage(error: unknown): string {
  if (error instanceof RosterRequestError && error.code === "meeting_closed") {
    return meetingZh.feedback.roster.closed;
  }
  const status = error instanceof RosterRequestError ? error.status : undefined;
  if (status === 429) return meetingZh.feedback.roster.rateLimited;
  if (status === 409) return meetingZh.feedback.roster.active;
  if (status === 423) return meetingZh.feedback.roster.locked;
  if (status === 401) return meetingZh.feedback.roster.unverified;
  return meetingZh.feedback.roster.unavailable;
}

export function rosterErrorText(error: unknown, fallback: string): string {
  return error instanceof RosterRequestError && error.status < 500 && /\p{Script=Han}/u.test(error.message) ? error.message : fallback;
}

export async function rosterRequest(path: string, options: {
  method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; token?: string; fetcher?: typeof fetch;
  credentials?: RequestCredentials; streaming?: boolean; meetingId?: string; slot?: string; signal?: AbortSignal;
  language?: "zh" | "en";
  displayZone?: string;
} = {}): Promise<Response> {
  options.signal?.throwIfAborted();
  const { method = "GET", body, token, fetcher = fetch, credentials = "same-origin", meetingId, slot } = options;
  const controller = options.streaming ? new AbortController() : undefined;
  const timeout = controller && setTimeout(() => controller.abort(), ROSTER_REQUEST_TIMEOUT_MS);
  const deadline = controller?.signal ?? AbortSignal.timeout(ROSTER_REQUEST_TIMEOUT_MS);
  const response = await fetcher(path, {
    method, credentials: token ? "omit" : credentials, cache: "no-store",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.displayZone ? { "X-Display-Time-Zone": options.displayZone } : {}),
      ...(options.language ? { "Accept-Language": options.language } : {}),
      ...(meetingId ? { "X-Roster-Meeting": encodeURIComponent(meetingId) } : {}),
      ...(slot ? { "X-Roster-Pass-Slot": slot } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
  }).finally(() => clearTimeout(timeout));
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
    // main.ts 同步引用本模块解析邀请，不能把配额契约和校验器带入首屏。
    if (data?.error?.code?.includes("quota")) {
      void import("../quota/rejection").then(({ notifyQuota, apiNotice }) => notifyQuota(apiNotice(data))).catch(() => {});
    }
    throw new RosterRequestError(response.status, data?.error?.message ?? meetingRuntime().rosterRequest, data?.error?.code);
  }
  return response;
}

export function createPublicRosterApi(fetcher?: typeof fetch, initialMeetingId?: string, initialSlot?: string) {
  let meetingId = initialMeetingId;
  let slot = initialSlot;
  function requireMeetingId(): string {
    if (!meetingId) throw new RosterRequestError(401, meetingRuntime().verifyFirst);
    return meetingId;
  }
  async function request<T extends { readonly meetingId: string }>(
    operation: string,
    { method, body, query = "", signal, requestSlot = slot }: {
      method?: "POST"; body?: unknown; query?: string; signal?: AbortSignal; requestSlot?: string;
    } = {},
  ): Promise<T> {
    const scope = operation === "verify" ? undefined : operation === "session" ? meetingId : requireMeetingId();
    const response = await rosterRequest(`${publicBase}/${operation}${query}`, {
      method, body, fetcher, meetingId: scope, slot: requestSlot, signal,
    });
    const data = await response.json() as T;
    if (typeof data?.meetingId !== "string" || !data.meetingId || (meetingId && meetingId !== data.meetingId)) {
      throw new RosterRequestError(409, meetingRuntime().wrongTab);
    }
    meetingId ??= data.meetingId;
    return data;
  }
  const pollPath = (poll: string) => `polls/${encodeURIComponent(poll)}`;
  return {
    async passStatus(pass: string, signal?: AbortSignal): Promise<RosterPassStatus> {
      const query = new URLSearchParams({ pass });
      const response = await rosterRequest(`${publicBase}/pass-status?${query}`, { fetcher, credentials: "omit", signal });
      return response.json() as Promise<RosterPassStatus>;
    },
    async verify(pass: string, code: string, check?: string, turnstileToken?: string) {
      const requestSlot = rosterPassSlot(pass);
      const session = await request<RosterSession>("verify", {
        method: "POST", body: { pass, code, check, turnstileToken }, requestSlot,
      });
      slot = requestSlot;
      return session;
    },
    session: ({ includePolls = false, signal }: { includePolls?: boolean; signal?: AbortSignal } = {}) =>
      request<RosterSession>("session", { query: includePolls ? "?include=polls" : "", signal }),
    streamToken: (signal?: AbortSignal) =>
      request<{ readonly meetingId: string; streamToken: string; expiresInSec: number }>("stream-token", { method: "POST", signal }),
    credentials: (consent = false) => request<MeetingSfuCredentials & { readonly meetingId: string }>(
      "credentials", { method: "POST", body: consent ? { consent } : undefined },
    ),
    raiseHand: async () => rosterRequest(`${publicBase}/raise-hand`, { method: "POST", fetcher, meetingId: requireMeetingId(), slot }),
    polls: async () => (await request<{ readonly meetingId: string; polls: RosterPoll[] }>("polls")).polls,
    vote: (poll: string, input: { option: string; note?: string; requestId?: string }) =>
      request<RosterBallot & { readonly meetingId: string }>(`${pollPath(poll)}/vote`, { method: "POST", body: input }),
    receipt: async (poll: string, language: Locale = "zh") =>
      (await rosterRequest(`${publicBase}/${pollPath(poll)}/receipt.pdf${language === "en" ? "?lang=en" : ""}`, {
        fetcher, credentials: "include", meetingId: requireMeetingId(), slot,
        displayZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })).blob(),
    statements: async () =>
      (await request<{ readonly meetingId: string; statements: RosterStatement[] }>("statements")).statements,
    submitStatement: (input: { kind: RosterStatementKind; content: string; requestId?: string }) =>
      request<{ readonly meetingId: string; statement: RosterStatement }>("statements", { method: "POST", body: input }),
  };
}
