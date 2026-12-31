import { randomInt } from "node:crypto";
import { DateTime, RecordId, TextCodec } from "surrealdb";
import type { MeetingSfuRoom, RosterMeetingCommand } from "@surreal-ck/shared";
import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { ROSTER_VERIFY_DENIED } from "@surreal-ck/shared/public-entry";
import { isSafeSheetTableName } from "@surreal-ck/shared/resource-quota";
import { buildCreateArchiveSheetsTransaction } from "@surreal-ck/shared/roster-archive-provisioning";
import { canonicalRosterWeightField, MAX_VOTING_ROSTER, rosterVotingSettingsSchema } from "@surreal-ck/shared/roster-meeting-voting";
import { ARCHIVE_SHEET_SPECS, archiveSheetLabel, isEntityWorkbookTable, type ArchiveKind } from "@surreal-ck/shared/workbook-system-specs";
import { z } from "zod";
import { resolveWorkspaceBySlug } from "../../ai/office/employee-service";
import { isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { systemWorkbookSessions } from "../db/system-workbook-session";
import { dateTimeTimestamp, toIsoDateTimeString } from "../db/surreal-values";
import { withDeadline } from "../db/operation-deadline";
import { env } from "../env";
import { startQuotaLoop } from "../quota/sweeps";
import { markWorkerLoopNotStarted } from "../quota/worker-liveness";
import { HttpError } from "../http-error";
import { WORKSPACE_READ_ONLY } from "../workspaces/workspace-write-access";
import { generateToken, hashToken, safeTextEqual, signPayload, verifySignature } from "../secure-token";
import { archivableTallyNotices, buildArchivedMeetingTally, frozenVoterStanding, readTallyNotice, type ArchivedTallyBasis, type TallyNotice } from "@surreal-ck/shared/roster-meeting-tally";
import { isFinallyArchived, readArchivedTally, readLiveTally, type FixedTally } from "./roster-archived-tally";
import {
  correctionView, planCorrection, previewChanged, readCorrectable, readCorrections, saveCorrectionEvidence, staleCorrection,
  type CorrectionPreviewInput, type CorrectionSubmitInput,
} from "./roster-correction";
import { archiveMeeting, formatIdentityHint, matchesArchiveSheet, verifyArchiveSheets, type archiveConfigSchema, type CorrectionWrite, type ExpectedSubject } from "./roster-archive";
import { BALLOT_SNAPSHOT_INTERVAL_MS, BALLOT_SNAPSHOT_LOOP, RosterBallotMonitor } from "./roster-ballot-monitor";
import { RosterSettlementStore, settlementDate, type SettlementBindings, type SettlementReceipt } from "./roster-settlement";
import { deliverCompanyOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";
import type { MeetingEvidenceArchive, EvidenceProjectionInput } from "./evidence-archive";
import { evidenceJson, type EvidenceJson } from "./evidence-vault";
import { renderEvidenceSummary } from "./roster-receipt-pdf";
import type { MeetingTrackRecording } from "./evidence-recording";
import type { EvidenceJob, EvidenceJobs } from "./evidence-jobs";
import type { EvidenceArtifact, EvidenceEvent } from "./evidence-ledger";
import { callRosterGateway, getRosterMeetingSession, readRosterMeetingQuota, rosterRowsApi, type RosterQuery } from "./roster-gateway";
import { RosterMeetingEvents } from "./roster-stream";
import { castVote, participantPolls, pollsForMeeting, publishPoll, readVoterStanding, receipt, recordDigest, voteAgendaSchema, voteResults, voteResultsWithAttendance, type Ballot } from "./roster-votes";
import { rosterRoomLocked, SFU_ROOM_TTL_MS, type PrivateMeetingSfu, type RoomRecording, type RosterSfuEvent, type SfuActor } from "./sfu";

type AdoptedRoom = ReturnType<PrivateMeetingSfu["adoptedManagedRooms"]>[number];

/** 等待指定时长；中止时立即返回。不阻止进程退出。 */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** 只用于无副作用的读取：中止时放弃等待结果。 */
async function abortable<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  if (!signal) return run();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  if (signal.aborted) throw signal.reason;
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([run(), aborted.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

const PASS_TABLE = "roster_meeting_pass";
const MEETING_TABLE = "roster_meeting";
const WINDOW = 15 * 60_000;
const LOCK = 30 * 60_000;
const SESSION_TTL = 2 * 60 * 60_000;
const PASS_TTL = 7 * 24 * 60 * 60_000;
const MAX_BUCKETS = 20_000;
const BALLOT_SNAPSHOT_WAIT = 10_000;
/** /health loops 中的收尾巡检标识。 */
const SETTLEMENT_LOOP = "roster-meeting-settlement";
const SETTLEMENT_INTERVAL_MS = 30_000;
const RECOVERY_READ_TIMEOUT_MS = 5_000;
const RECOVERY_RETRY_MS = 250;
const RECOVERY_MAX_RETRY_MS = 2_000;
const RECOVERY_LIMIT_MS = 30 * 60_000;
const RECOVERY_LOG_MS = 30_000;
/** 预留开始凭证不足此时长时，可能是另一个仍在运行的后端正在开会，不能当作残留清掉。 */
const RECOVERY_START_GRACE_MS = 10_000;
export const MAX_ROSTER_BATCH = 500;
const slugPattern = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const passPattern = /^([a-z0-9][a-z0-9-]{0,62})\.[A-Za-z0-9_-]{43}$/u;
const meetingClosedMessage = "本场债权人会议已结束，请使用最新场次参会链接";
const passRevokedMessage = "该参会凭证已作废，请使用最新签发的参会凭证";
const admissionSchema = z.enum(["direct", "waiting"]);
const concurrencySchema = z.enum(["replace", "reject"]);
const checkModeSchema = z.enum(["full", "suffix4"]);
const presetSchema = z.object({
  key: z.string(), sheet_key: z.string(), display_key: z.string(),
  check_key: z.string().optional(), check_label: z.string().optional(), check_mode: checkModeSchema.optional(),
  admission: admissionSchema, concurrency: concurrencySchema,
  vote_agenda: voteAgendaSchema.optional(), vote_weight_key: z.string().optional(),
});
const cookieSchema = z.strictObject({
  slug: z.string().regex(slugPattern), meeting: z.string(), pass: z.string(),
  generation: z.number().int().positive(), session: z.string(), exp: z.number().int().positive(),
  slot: z.string().length(12).regex(/^[a-f0-9]{12}$/u).optional(),
});

type Cookie = z.infer<typeof cookieSchema>;
export type RosterSessionCookie = { raw: string | undefined; meetingId?: string; slot?: string };
export type RosterCreditorStream = {
  role: "creditor"; database: string; meetingId: string; passId: string; generation: number; session: string; expiresAt: number;
  slot?: string;
};
type Admission = z.infer<typeof admissionSchema>;
type LeaseState = "waiting" | "admitted" | "kicked";
type Query = RosterQuery;
type Media = Pick<PrivateMeetingSfu, "maxSeats" | "startRoster" | "endRoster" | "hasRosterRoom" | "rosterCredentials" | "dropRoster"
  | "isRosterLocked" | "rosterFocus" | "raiseRosterHand" | "rosterModeration" | "moderateRoster" | "assertRosterHost">
  & Partial<Pick<PrivateMeetingSfu, "isReadonly" | "isRecordingInterrupted" | "setRosterEventSink" | "flushRosterEvents" | "isTranscribing" | "isTranscriptionPaused"
  | "adoptedManagedRooms" | "attachRoster" | "whenReady" | "rosterMeetingForRoom">>;
type Deps = {
  assertWorkspaceWritable?: (database: string) => Promise<void>;
  getSession?: (db: string) => Promise<Query>;
  getSystemWorkbookSession?: (db: string) => Query;
  resolveWorkspace?: typeof resolveWorkspaceBySlug;
  readQuota?: typeof readRosterMeetingQuota;
  getPepper?: () => string | undefined;
  media?: Media;
  evidence?: MeetingEvidenceArchive;
  recording?: Pick<MeetingTrackRecording, "ready" | "collect">;
  evidenceJobs?: EvidenceJobs;
  settlement?: RosterSettlementStore;
  companyAlert?: (alert: OpsAlert) => Promise<void>;
  requireEvidence?: boolean;
  now?: () => number;
};
type Meeting = {
  id: RecordId; title: string; roster_sheet: RecordId; display_field: string; check_field?: string;
  check_mode?: z.infer<typeof checkModeSchema>; check_label?: string; admission: Admission;
  concurrency: z.infer<typeof concurrencySchema>; status: "open" | "closed"; scheduled_at: unknown; ends_at?: unknown; room_id?: string;
  vote_weight_key?: string; vote_agenda?: z.infer<typeof voteAgendaSchema>; voting_settings?: unknown;
  roster_snapshot?: ExpectedSubject[]; attendance_sheet?: RecordId; vote_sheet?: RecordId; ballot_sheet?: RecordId;
  archived_at?: unknown; ended_at?: unknown; settlement_pending?: boolean; corrected_at?: unknown;
};
type StatementRow = {
  id: RecordId; meeting: RecordId; pass: RecordId; attendee_name: string; identity_hint: string;
  kind: "question" | "statement"; content: string; created_at: unknown;
};
export type RosterStatementView = {
  id: string; kind: "question" | "statement"; content: string;
  attendee_name: string; identity_hint: string; created_at: string;
};
type Pass = {
  id: RecordId; meeting: RecordId; roster_row: RecordId; status: "active" | "revoked"; code_hash: string;
  expires_at: unknown; opened_at?: unknown; failure_count: number; failure_window_at?: unknown; locked_until?: unknown;
  lease_generation: number; lease_session?: string; lease_expires_at?: unknown; lease_verified_at?: unknown; lease_state?: LeaseState;
};
type PassStatus = {
  status: "open" | "closed" | "revoked" | "invalid";
  title?: string;
  scheduledAt?: string;
  message?: string;
};
type SessionContext = {
  db: Query; database: string; meeting: Meeting; pass: Pass; state: LeaseState | "replaced" | "revoked"; name: string;
  identityHint: string; canReadReceipt: boolean; expiresAt: number;
};
type Sheet = { id: RecordId; workbook: RecordId; table_name: string; column_defs: unknown; template_sheet_key?: string };
type RosterRow = { id: RecordId; name: unknown; check_value?: unknown };
type CheckMode = z.infer<typeof checkModeSchema>;
export type RosterInvitation = { name: string; pass: string; code: string; identityHint: string; checkLabel?: string; checkMode?: CheckMode };
type Actor = SfuActor;
type Create = {
  title: string; scheduled_at: string; creation_zone?: string; ends_at?: string; sheet_id: string; display_field?: string;
  check_field?: string; check_mode?: z.infer<typeof checkModeSchema>; check_label?: string;
  admission?: Admission; concurrency?: Meeting["concurrency"]; preset_key?: string;
};

type VerifyFailure = "pass_not_found" | "pass_inactive" | "meeting_closed" | "row_missing" | "code_mismatch" | "check_mismatch";
type VerifyRateLimit = "source_rate_limited" | "pass_rate_limited" | "rate_limit_capacity";
type VerifyRejection = VerifyFailure | VerifyRateLimit | "invalid_pass" | "workspace_missing" | "origin_mismatch" |
  "invalid_body" | "turnstile_missing" | "turnstile_failed" | "challenge_rate_limited" | "room_locked" | "concurrent_session";

export function warnRosterVerifyRejected(reason: VerifyRejection): void {
  console.warn("[meeting-roster] verify rejected", { reason });
}

export const rosterDenied = () => new HttpError(401, ROSTER_VERIFY_DENIED.code, ROSTER_VERIFY_DENIED.message);
const rateLimited = (reason: VerifyRateLimit) => {
  warnRosterVerifyRejected(reason);
  return new HttpError(429, "meeting-roster-rate-limit", "请求过于频繁，请稍后重试");
};
const missing = () => new HttpError(404, "meeting-roster-not-found", "没有找到会议或名册记录");
const invalid = () => new HttpError(400, "meeting-roster-invalid", "名册会议参数无效");
const unavailable = () => new HttpError(503, "meeting-roster-unavailable", "名册会议服务尚未启用");
const conflict = () => new HttpError(409, "meeting-roster-conflict", "会议状态已改变，请刷新后重试");
const quotaError = () => new HttpError(409, "meeting-roster-quota", "名册会议记录配额不足，未更改任何凭证");
const noRoom = () => new HttpError(409, "meeting-roster-room-unavailable", "大会尚未开始或媒体服务需要重新开启");

function writeError(cause: unknown): never {
  const message = cause instanceof Error ? cause.message : "";
  const quota = extractNativeQuotaError(cause);
  if (quota?.code === "quota_exceeded") throw quotaError();
  if (message.includes("roster-row-missing")) throw missing();
  if (quota?.code === "quota_conflict" || quota?.code === "quota_policy_changed" || isAtomicConflict(cause)
    || /roster-pass-conflict|roster_meeting_pass_(one_active|hash_unique)|transaction conflict/iu.test(message)) {
    throw conflict();
  }
  if (quota?.code === "quota_ledger_unavailable" || quota?.code === "quota_ledger_rebuilding") {
    throw new HttpError(503, "meeting-roster-quota-unavailable", "会议配额暂不可用，请稍后重试");
  }
  throw cause;
}

function statement<T>(result: unknown, index = 0): T[] {
  if (!Array.isArray(result) || !Array.isArray(result[index])) return [];
  return result[index] as T[];
}

function record(table: string, value: string, onInvalid = invalid): RecordId {
  if (value.startsWith(`${table}:`) && value.length <= 512) {
    try {
      const id = TextCodec.parseRecordId(value);
      if (id.table.name === table) return id;
    } catch {
      // 无法解析的 ID 直接按参数错误处理，避免在数据库绑定阶段抛出 500。
    }
  }
  throw onInvalid();
}

function rosterSubject(id: RecordId): string {
  return `roster:${id}`;
}

function nextRefresh(now: number, deadlines: number[]): number | undefined {
  const next = Math.min(...deadlines.filter((deadline) => deadline > now));
  return Number.isFinite(next) ? next : undefined;
}

function fieldText(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "bigint" ? String(value).trim() : "";
}

function checkText(value: unknown, mode: CheckMode | undefined): string {
  const text = fieldText(value);
  if (mode !== "suffix4") return text;
  // 校对识别码时，末尾 ASCII 字母的大小写不影响后四位。
  return text.length < 4 ? "" : text.slice(-4).replace(/[a-z]/g, (letter) => letter.toUpperCase());
}

function codeDigest(code: string, pepper: string, salt = generateToken(16)): string {
  return `${salt}.${signPayload(`access-code:${salt}:${code}`, pepper)}`;
}

function meetingView(row: Meeting) {
  return {
    id: String(row.id), title: row.title, scheduled_at: toIsoDateTimeString(row.scheduled_at),
    ends_at: toIsoDateTimeString(row.ends_at), sheet_id: String(row.roster_sheet), display_field: row.display_field,
    check_field: row.check_field, check_mode: row.check_mode, check_label: row.check_label,
    admission: row.admission, concurrency: row.concurrency, status: row.status, room_id: row.room_id,
    ...(row.corrected_at ? { corrected_at: toIsoDateTimeString(row.corrected_at) } : {}),
  };
}

function passView(row: Pass, identityHint: string) {
  return {
    id: String(row.id), row_id: String(row.roster_row), status: row.status,
    opened_at: toIsoDateTimeString(row.opened_at), expires_at: toIsoDateTimeString(row.expires_at),
    failure_count: row.failure_count ?? 0, locked_until: toIsoDateTimeString(row.locked_until),
    lease_state: row.lease_state, generation: row.lease_generation, identityHint,
  };
}

function statementView(row: StatementRow): RosterStatementView {
  return {
    id: String(row.id),
    kind: row.kind,
    content: row.content,
    attendee_name: row.attendee_name,
    identity_hint: row.identity_hint,
    created_at: toIsoDateTimeString(row.created_at) ?? new Date().toISOString(),
  };
}

class StatementLimits {
  private readonly passes = new Map<string, { count: number; until: number }>();
  private nextCleanup = 0;

  consume(passId: string, now: number): void {
    if (now >= this.nextCleanup) {
      this.nextCleanup = now + 60_000;
      for (const [key, bucket] of this.passes) {
        if (bucket.until <= now) this.passes.delete(key);
      }
    }
    const previous = this.passes.get(passId);
    const current = previous && previous.until > now ? previous : { count: 0, until: now + WINDOW };
    if (!previous && this.passes.size >= MAX_BUCKETS) {
      throw new HttpError(429, "meeting-roster-rate-limit", "发言提交过于频繁，请稍后重试");
    }
    if (current.count >= 20) {
      throw new HttpError(429, "meeting-roster-rate-limit", "发言提交过于频繁，请稍后重试");
    }
    current.count += 1;
    this.passes.set(passId, current);
  }
}

type Bucket = { count: number; until: number; lockedUntil?: number };
class VerifyLimits {
  private readonly sources = new Map<string, Bucket>();
  private readonly passes = new Map<string, Bucket>();
  private nextCleanup = 0;

  private bucket(map: Map<string, Bucket>, key: string, now: number): Bucket {
    const previous = map.get(key);
    if (previous && Math.max(previous.until, previous.lockedUntil ?? 0) > now) return previous;
    if (!previous && map.size >= MAX_BUCKETS) throw rateLimited("rate_limit_capacity");
    const current = { count: 0, until: now + WINDOW };
    map.set(key, current);
    return current;
  }

  startSource(source: string, now: number): void {
    if (now >= this.nextCleanup) {
      this.nextCleanup = now + 60_000;
      for (const map of [this.sources, this.passes]) {
        for (const [key, value] of map) {
          if (Math.max(value.until, value.lockedUntil ?? 0) <= now) map.delete(key);
        }
      }
    }
    if (++this.bucket(this.sources, source, now).count > 30) throw rateLimited("source_rate_limited");
  }

  start(source: string, hash: string, now: number): void {
    this.startSource(source, now);
    this.check(hash, now);
  }

  check(hash: string, now: number): void {
    if ((this.bucket(this.passes, hash, now).lockedUntil ?? 0) > now) throw rateLimited("pass_rate_limited");
  }

  fail(hash: string, now: number): void {
    this.check(hash, now);
    const bucket = this.bucket(this.passes, hash, now);
    if (++bucket.count >= 5) bucket.lockedUntil = now + LOCK;
  }

  success(hash: string): void { this.passes.delete(hash); }
}

export class RosterSettlementSweepError extends Error {
  constructor(faults: number) {
    super(`${faults} 场会议收尾因依赖故障未完成`);
    this.name = "RosterSettlementSweepError";
  }
}

export class RosterMeetingService {
  private readonly archivedBases = new Map<string, FixedTally>();
  private readonly assertWorkspaceWritable: NonNullable<Deps["assertWorkspaceWritable"]>;
  readonly events = new RosterMeetingEvents();
  private readonly getSession: NonNullable<Deps["getSession"]>;
  private readonly getSystemWorkbookSession: NonNullable<Deps["getSystemWorkbookSession"]>;
  private readonly resolveWorkspace: typeof resolveWorkspaceBySlug;
  private readonly getPepper: NonNullable<Deps["getPepper"]>;
  private readonly readQuota: NonNullable<Deps["readQuota"]>;
  private readonly media?: Media;
  private readonly evidence?: MeetingEvidenceArchive;
  private readonly recording?: Deps["recording"];
  private readonly requireEvidence: boolean;
  private readonly evidenceJobs?: EvidenceJobs;
  private readonly settlement?: RosterSettlementStore;
  private readonly companyAlert: (alert: OpsAlert) => Promise<void>;
  private settlementScan?: Promise<void>;
  private readonly ballotMonitor?: RosterBallotMonitor;
  private readonly now: () => number;
  private readonly limits = new VerifyLimits();
  private readonly statementLimits = new StatementLimits();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(deps: Deps = {}) {
    this.assertWorkspaceWritable = deps.assertWorkspaceWritable ?? (async () => {});
    this.getSession = deps.getSession ?? getRosterMeetingSession;
    this.getSystemWorkbookSession = deps.getSystemWorkbookSession ?? systemWorkbookSessions.session;
    this.resolveWorkspace = deps.resolveWorkspace ?? resolveWorkspaceBySlug;
    this.getPepper = deps.getPepper ?? (() => env.MEETING_ROSTER_PEPPER);
    this.media = deps.media;
    this.evidence = deps.evidence;
    this.recording = deps.recording;
    this.evidenceJobs = deps.evidenceJobs;
    this.settlement = deps.settlement;
    this.companyAlert = deps.companyAlert ?? deliverCompanyOpsAlert;
    this.requireEvidence = deps.requireEvidence ?? false;
    if (this.settlement) {
      this.ballotMonitor = new RosterBallotMonitor(this.settlement.ballots, this.settlement.ballotAlerts, this.companyAlert, deps.now);
    }
    this.media?.setRosterEventSink?.((event) => this.recordSfuEvent(event));
    this.now = deps.now ?? Date.now;
    this.readQuota = deps.readQuota ?? readRosterMeetingQuota;
  }

  get supportsSettlement() { return this.settlement !== undefined; }

  private async settlementFailure(receipt: SettlementReceipt, stage: "start" | "close") {
    try {
      await this.settlement?.recordFailure(receipt, stage);
      if (!await this.settlement?.alertDue(receipt, stage)) return;
      await this.companyAlert({ key: `roster-settlement-${stage}-${recordDigest(receipt.database, receipt.meeting)}`,
      severity: "critical", title: "名册会议收尾需要处理", detail: { stage } });
      await this.settlement?.markAlerted(receipt, stage);
    }
    catch { console.error("[meeting-roster] 无法送达公司收尾告警"); }
  }

  startSettlementPatrol() {
    if (!this.settlement || !this.evidenceJobs || !this.getPepper()) {
      // 生产启用了名册会议却凑不齐收尾依赖：在 /health 里明确显示未启动，而不是静默缺席。
      if (this.requireEvidence && this.media && this.getPepper()) {
        markWorkerLoopNotStarted(SETTLEMENT_LOOP, SETTLEMENT_INTERVAL_MS);
        markWorkerLoopNotStarted(BALLOT_SNAPSHOT_LOOP, BALLOT_SNAPSHOT_INTERVAL_MS);
      }
      return;
    }
    const loop = startQuotaLoop({
      name: SETTLEMENT_LOOP,
      intervalMs: SETTLEMENT_INTERVAL_MS,
      tickTimeoutMs: 2 * 60_000,
      runOnce: () => {
        this.settlementScan ??= this.scanSettlement().finally(() => { this.settlementScan = undefined; });
        return this.settlementScan;
      },
      onError: () => console.error("[meeting-roster] 收尾巡检暂不可用"),
    });
    // 表决快照独立巡检，不占用收尾巡检的时限。
    const snapshots = startQuotaLoop({
      name: BALLOT_SNAPSHOT_LOOP,
      intervalMs: BALLOT_SNAPSHOT_INTERVAL_MS,
      tickTimeoutMs: 2 * 60_000,
      runOnce: () => this.scanBallotSnapshots(),
      onError: () => console.error("[meeting-roster] 表决快照巡检未完成"),
    });
    return async () => {
      loop.stop();
      snapshots.stop();
      await Promise.allSettled([this.settlementScan, this.ballotMonitor?.idle()]);
    };
  }

  /** 到期前保持表决快照最新，并在采集持续失败时告警。 */
  async scanBallotSnapshots(): Promise<void> {
    if (!this.mediaReadonly) await this.ballotMonitor?.scan();
  }

  private async rememberVoter(database: string, meeting: string, pass: string) {
    // 登记失败不影响正常入场，巡检会在到期前补登。
    await this.settlement?.ballots.rememberVoter(database, meeting, pass).catch((error: unknown) => {
      console.error("[meeting-roster] 到期续投入场登记失败，将由巡检补登", { errorName: error instanceof Error ? error.name : typeof error });
    });
  }

  /** 单场会议的业务拒绝只走该会议自己的告警；巡检本身或依赖故障在处理完本轮后抛出，供 /health 记为失败。 */
  async scanSettlement() {
    const store = this.settlement;
    if (!store || !this.evidenceJobs || this.mediaReadonly) return;
    let faults = 0;
    for (let receipt of await store.due()) {
      try {
        const attention = await store.attention(receipt);
        if (attention.pendingStart) {
          // A reserved start is not evidence of an actual start. Retire an
          // identified partial media room, never promote it to a proof.
          const room = receipt.pending_room;
          if (room && this.media) await this.media.endRoster(receipt.database, room);
          await this.settlementFailure(receipt, "start");
          // If the media response was lost the room may not be identified;
          // leave the pending receipt visible, never accept another start.
          if (room && receipt.start_token) await store.failedStart(receipt.database, receipt.meeting, receipt.start_token, true);
        } else if (attention.closed || attention.automatic) {
          if (!receipt.room) continue;
          if (!attention.closed) receipt = await store.requestClose(receipt.database, receipt.meeting, receipt.room,
            "system-expiry", true);
          const job = { kind: "roster" as const, workspace: receipt.database, meeting: receipt.meeting,
            room: receipt.room!, actor: receipt.closed_by!, at: settlementDate(receipt) };
          // A legacy queue may already have marked its evidence done while
          // an explicitly requested settlement still needs archive verification.
          if (await this.evidenceJobs.isFinished(job) && !receipt.completed_at) await this.finalizeEvidence(job);
          else { await this.evidenceJobs.enqueue(job); this.wakeEvidence(); }
        }
      } catch (error) {
        console.error("[meeting-roster] 收尾巡检失败", { errorName: error instanceof Error ? error.name : typeof error,
          ...(error instanceof HttpError ? { errorCode: error.code } : {}) });
        if (!(error instanceof HttpError) || error.status >= 500) faults++;
        await this.settlementFailure(receipt, "close");
      } finally { await store.defer(receipt); }
    }
    if (faults) throw new RosterSettlementSweepError(faults);
  }

  private async allowExisting(database: string, meeting: Meeting, pass: Pass) {
    if (this.settlement && (await this.settlement.lookup(database, String(meeting.id)))?.closed_at) throw rosterDenied();
    try { await this.assertWorkspaceWritable(database); }
    catch (error) {
      if (!(error instanceof HttpError) || error.code !== "workspace-read-only" || !meeting.room_id
        || !await this.settlement?.grace(database, String(meeting.id), meeting.room_id, { pass: pass.id, generation: pass.lease_generation })) throw error;
    }
  }

  async existingHostCredential(actor: Actor, room: string): Promise<"host" | "cohost" | undefined> {
    if (!this.settlement || !this.evidence || !this.media?.rosterMeetingForRoom) return;
    const meeting = this.media.rosterMeetingForRoom(actor, room);
    if (!meeting) return;
    for (const event of [...await this.evidence.events(actor.workspace, meeting)].reverse()) {
      if (event.kind !== "participant_joined") continue;
      const payload = event.payload as { room?: string; subject?: string; role?: string } | null;
      if (payload?.room !== room || payload.subject !== actor.subject || (payload.role !== "host" && payload.role !== "cohost")) continue;
      if (await this.settlement.grace(actor.workspace, meeting, room, undefined, new DateTime(new Date(Date.parse(event.at) + 1000)))) return payload.role;
    }
  }

  assertEnabled(): string {
    const pepper = this.getPepper();
    if (!pepper || pepper.length < 32) throw unavailable();
    return pepper;
  }

  private withWorkspace<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
    this.queues.set(key, result);
    const cleanup = () => { if (this.queues.get(key) === result) this.queues.delete(key); };
    void result.then(cleanup, cleanup);
    return result;
  }

  private async meeting(db: Query, id: string | RecordId): Promise<Meeting | undefined> {
    return statement<Meeting>(await db.query("SELECT * FROM $id;", {
      id: typeof id === "string" ? record(MEETING_TABLE, id) : id,
    }))[0];
  }

  private async recordSfuEvent(event: RosterSfuEvent) {
    const db = await this.getSession(event.workspace);
    const passId = record(PASS_TABLE, event.pass);
    const pass = await this.pass(db, passId);
    const id = new RecordId("roster_meeting_event", "sfu_" + recordDigest(event.pass, event.key));
    let exceptional = false;
    try { await this.assertWorkspaceWritable(event.workspace); }
    catch (cause) {
      if (!(cause instanceof HttpError) || cause.code !== "workspace-read-only" || !this.settlement || !pass
        || event.generation === undefined) throw cause;
      exceptional = true;
    }
    if (exceptional && pass && event.generation !== undefined) {
      await this.settlement!.recordPresence(event.workspace, String(pass.meeting), event.roomId, {
        id, pass: passId, kind: event.kind, at: new DateTime(new Date(event.at)), connection: event.connection,
        actor: event.actor, generation: event.generation,
      });
    } else {
      await db.query(`
        IF !record::exists($id) {
          LET $identity = (SELECT id, meeting, roster_row FROM $pass)[0];
          IF $identity != NONE {
            CREATE $id SET meeting = $identity.meeting, subject = $identity.roster_row, pass = $identity.id,
              kind = $kind, at = $at, connection = $connection, actor = $actor;
          };
        };
      `, { id, pass: passId, kind: event.kind, at: new DateTime(new Date(event.at)),
        connection: event.connection, actor: event.actor });
      if (pass && event.kind === "joined" && event.generation !== undefined && event.generation === pass.lease_generation) {
        await this.settlement?.rememberAttendee(event.workspace, String(pass.meeting), event.roomId, pass.id, event.generation);
      }
    }
    if (this.evidence && pass) await this.appendEvidence(event.workspace, String(pass.meeting), event.key, event.kind, event.at, {
      subject: String(pass.roster_row), pass: String(pass.id), connection: event.connection ?? null, actor: event.actor ?? null,
    });
    if (pass && event.kind === "joined") this.events.publish(event.workspace, String(pass.meeting), "admin");
  }

  private appendEvidence(database: string, meeting: string, id: string, kind: string, at: number, payload: EvidenceJson) {
    return this.evidence?.append(database, meeting, { id, kind, at: new Date(at).toISOString(), payload });
  }

  private async requireMeeting(db: Query, id: string): Promise<Meeting> {
    const meeting = await this.meeting(db, id);
    if (!meeting) throw missing();
    return meeting;
  }

  private open(meeting: Pick<Meeting, "status" | "ends_at" | "settlement_pending">, now = this.now()): boolean {
    return meeting.status === "open" && !meeting.settlement_pending && (!meeting.ends_at || dateTimeTimestamp(meeting.ends_at) > now);
  }

  private async sheet(db: Query, id: RecordId): Promise<Sheet> {
    let sheet = statement<Sheet>(await db.query(
      "SELECT id, workbook, table_name, column_defs, template_sheet_key FROM $id;", { id },
    ))[0];
    if (!sheet) {
      sheet = statement<Sheet>(await db.query(
        "SELECT id, workbook, table_name, column_defs, template_sheet_key FROM sheet WHERE id = $id LIMIT 1;", { id },
      ))[0];
    }
    const workbookId = sheet?.workbook
      ? statement<RecordId>(await db.query("SELECT VALUE id FROM $workbook LIMIT 1;", { workbook: sheet.workbook }))[0]
      : undefined;
    if (!sheet || !workbookId || !isSafeSheetTableName(sheet.table_name)) {
      console.warn("[meeting-roster] sheet lookup rejected", {
        reason: !sheet ? "sheet-missing" : !sheet.workbook ? "workbook-ref-missing" : !workbookId ? "workbook-missing" : "unsafe-table-name",
        hasSheet: Boolean(sheet),
        hasWorkbookRef: Boolean(sheet?.workbook),
        workbookExists: Boolean(workbookId),
        safeTableName: sheet ? isSafeSheetTableName(sheet.table_name) : false,
      });
      throw missing();
    }
    return sheet;
  }

  async create(db: Query, subject: string, input: Create) {
    this.assertEnabled();
    const sheet = await this.sheet(db, record("sheet", input.sheet_id));
    const preset = input.preset_key && await this.preset(db, sheet, input.preset_key);
    const display = input.display_field ?? (preset || undefined)?.display_key;
    const check = input.check_field ?? (preset || undefined)?.check_key;
    const checkMode = input.check_mode ?? (preset || undefined)?.check_mode;
    const checkLabel = input.check_label ?? (preset || undefined)?.check_label;
    const admission = input.admission ?? (preset || undefined)?.admission;
    const concurrency = input.concurrency ?? (preset || undefined)?.concurrency ?? "replace";
    const keys = new Set(Array.isArray(sheet.column_defs)
      ? sheet.column_defs.flatMap((column: unknown) => (typeof column === "object" && column !== null && "key" in column ? [column.key] : []))
      : []);
    const scheduled = Date.parse(input.scheduled_at);
    const ends = input.ends_at === undefined ? undefined : Date.parse(input.ends_at);
    if (!display || !keys.has(display) || (check && !keys.has(check)) || (!check && (checkMode || checkLabel))
      || !admission || !Number.isFinite(scheduled) || (ends !== undefined && (!Number.isFinite(ends) || ends <= scheduled))) throw invalid();
    const [created] = statement<Meeting>(await db.query(`
      CREATE roster_meeting SET title = $title, roster_sheet = $sheet, scheduled_at = $scheduled, ends_at = $ends, creation_zone = $zone,
        display_field = $display, check_field = $check, check_mode = $checkMode, check_label = $checkLabel,
        admission = $admission, concurrency = $concurrency, created_by = $subject,
        vote_weight_key = $weightKey, vote_agenda = $agenda;
    `, {
      title: input.title, sheet: sheet.id, zone: input.creation_zone, scheduled: new DateTime(new Date(scheduled)),
      ends: ends === undefined ? undefined : new DateTime(new Date(ends)),
      display, check, checkMode, checkLabel, admission, concurrency, subject,
      weightKey: (preset || undefined)?.vote_weight_key ?? canonicalRosterWeightField(sheet.column_defs),
      agenda: (preset || undefined)?.vote_agenda,
    }));
    if (!created) throw conflict();
    return meetingView(created);
  }

  private async preset(db: Query, sheet: Sheet, key: string) {
    const [row] = statement<{ presets?: unknown }>(await db.query(
      "SELECT template.roster_meeting_presets AS presets FROM $workbook;", { workbook: sheet.workbook },
    ));
    const parsed = z.array(presetSchema).safeParse(row?.presets);
    const preset = parsed.success && parsed.data.find((item) => item.key === key && item.sheet_key === sheet.template_sheet_key);
    if (!preset) {
      console.warn("[meeting-roster] preset lookup rejected", {
        reason: !parsed.success ? "presets-missing-or-invalid" : "preset-not-found",
        presetCount: parsed.success ? parsed.data.length : 0,
        hasTemplateSheetKey: Boolean(sheet.template_sheet_key),
      });
      throw missing();
    }
    return preset;
  }

  async list(database: string) {
    this.assertEnabled();
    const db = await this.getSession(database);
    const pending = await this.settlement?.pending(database);
    return statement<Meeting>(await db.query("SELECT * FROM roster_meeting ORDER BY scheduled_at DESC;")).map(row => ({ ...meetingView(row),
      ...(pending?.has(String(row.id)) ? { settlement_pending: true } : {}),
    }));
  }

  async passes(database: string, meetingId: string) {
    this.assertEnabled();
    const db = await this.getSession(database);
    return this.readPasses(db, await this.requireMeeting(db, meetingId));
  }

  private async checkValuesBySubject(db: Query, meeting: Meeting, rowIds: RecordId[]): Promise<Map<string, unknown>> {
    const values = new Map<string, unknown>();
    if (!meeting.check_field || !rowIds.length) return values;
    const unique = [...new Map(rowIds.map((id) => [String(id), id])).values()];
    for (let index = 0; index < unique.length; index += MAX_ROSTER_BATCH) {
      const batch = unique.slice(index, index + MAX_ROSTER_BATCH);
      const fetched = await this.rosterRows(db, meeting, batch).catch(() => [] as RosterRow[]);
      for (const row of fetched) {
        if (row?.id) values.set(String(row.id), row.check_value);
      }
    }
    return values;
  }

  private async readPasses(db: Query, meeting: Meeting) {
    const passes = statement<Pass>(await db.query(`
      SELECT id, roster_row, status, opened_at, expires_at, failure_count, locked_until, lease_state, lease_generation
        FROM roster_meeting_pass WHERE meeting = $meeting ORDER BY id;
    `, { meeting: meeting.id }));
    const checkValues = passes.length
      ? await this.checkValuesBySubject(db, meeting, passes.map((pass) => pass.roster_row))
      : new Map<string, unknown>();
    return passes.map((pass) => passView(
      pass,
      formatIdentityHint(checkValues.get(String(pass.roster_row)), String(pass.id)),
    ));
  }

  async issue(database: string, slug: string, meetingId: string, rows: string[], actor: string, replace = false): Promise<RosterInvitation[]> {
    const pepper = this.assertEnabled();
    if (rows.length > MAX_ROSTER_BATCH) {
      throw new HttpError(400, "meeting-roster-invalid", `每次最多签发 ${MAX_ROSTER_BATCH} 份参会凭证`);
    }
    if (!rows.length || (replace && rows.length !== 1)) throw invalid();
    return this.withWorkspace(database, async () => {
      const db = await this.getSession(database);
      const meeting = await this.requireMeeting(db, meetingId);
      if (!this.open(meeting)) throw conflict();
      const sheet = (await this.boundSheets(db, meeting)).find(({ id }) => String(id) === String(meeting.roster_sheet));
      if (!sheet) throw missing();
      const ids = rows.map((row) => record(sheet.table_name, row, () =>
        new HttpError(400, "meeting-roster-invalid", "所选名册记录无效，请刷新名册后重试")));
      if (new Set(ids.map(String)).size !== rows.length) {
        throw new HttpError(400, "meeting-roster-invalid", "同一批次不能重复选择同一位名册人员");
      }
      const quota = await this.readQuota(database).catch((cause: unknown) => {
        // 快照预检用于提前提示，签发事务仍由引擎原子裁决配额。
        console.warn("[meeting-roster] pass quota precheck unavailable", { code: extractNativeQuotaError(cause)?.code });
        return null;
      });
      const remaining = quota?.ledger.usage_trusted
        ? quota.usage?.tables.find((row) => row.table === PASS_TABLE)?.record.remaining
        : null;
      if (remaining != null && BigInt(remaining) < BigInt(rows.length)) throw quotaError();
      const roster = await this.rosterRows(db, meeting, ids);
      if (roster.length !== ids.length) throw missing();
      const entries = roster.map((row) => {
        const name = fieldText(row.name);
        if (!name || (meeting.check_field && !checkText(row.check_value, meeting.check_mode))) {
          throw new HttpError(400, "meeting-roster-invalid", "所选名册记录缺少姓名或有效的校对信息");
        }
        const pass = `${slug}.${generateToken()}`;
        const code = String(randomInt(100_000, 1_000_000));
        const id = new RecordId(PASS_TABLE, crypto.randomUUID());
        return { row: row.id, id, name, pass, code, identityHint: formatIdentityHint(row.check_value, String(id)),
          passHash: hashToken(pass, pepper), codeHash: codeDigest(code, pepper) };
      });
      const expires = Math.min(this.now() + PASS_TTL, dateTimeTimestamp(meeting.ends_at) || Infinity);
      // 不同场会议仍会竞争同一工作区的配额计数。仅在确定回滚时重试整笔签发。
      const result = await retryAtomicConflict(() => db.query(`
          BEGIN TRANSACTION;
          IF !(SELECT VALUE id FROM $meeting WHERE status = "open" AND (ends_at = NONE OR ends_at > time::now()))[0] {
            THROW "roster-pass-conflict";
          };
          LET $roster = api::invoke('${rosterRowsApi}', { method: 'post', body: { meeting: $meeting, ids: $ids } });
          IF $roster.status != 200 OR array::len($roster.body) != array::len($ids) { THROW "roster-row-missing"; };
          LET $retired = IF $replace {
            UPDATE roster_meeting_pass SET status = "revoked", lease_generation += 1
            WHERE meeting = $meeting AND roster_row = $ids[0] AND status = "active" RETURN id, roster_row
          } ELSE { [] };
          FOR $item IN $retired {
            CREATE roster_meeting_audit SET action = "revoked", target = $item.id, actor = $actor;
            CREATE roster_meeting_event SET meeting = $meeting, pass = $item.id, subject = $item.roster_row, kind = "revoked", actor = $actor;
          };
          FOR $entry IN $entries {
            CREATE $entry.id SET meeting = $meeting, roster_row = $entry.row,
              pass_hash = $entry.passHash, code_hash = $entry.codeHash, expires_at = $expires;
            CREATE roster_meeting_audit SET action = "issued", target = $entry.id, actor = $actor;
          };
          RETURN $retired;
          COMMIT TRANSACTION;
        `, {
          entries: entries.map(({ row, id, passHash, codeHash }) => ({ row, id, passHash, codeHash })),
          meeting: meeting.id, ids, expires: new DateTime(new Date(expires)), replace, actor,
        })).catch(writeError);
      const retired = statement<{ id: RecordId }>(result);
      const scope = String(meeting.id);
      if (!retired.length) this.events.publish(database, scope, "admin");
      for (const { id } of retired) this.events.publish(database, scope, { targetPassId: String(id) });
      if (meeting.room_id) {
        for (const { id } of retired) await this.media?.dropRoster(database, meeting.room_id, rosterSubject(id));
      }
      return entries.map(({ name, pass, code, identityHint }) => ({
        name, pass, code, identityHint, checkLabel: meeting.check_field ? meeting.check_label || "名册校对" : undefined,
        checkMode: meeting.check_field ? meeting.check_mode ?? "full" : undefined,
      }));
    });
  }

  private async pass(db: Query, id: RecordId): Promise<Pass | undefined> {
    return statement<Pass>(await db.query("SELECT * FROM $id;", { id }))[0];
  }

  private async boundSheets(db: Query, meeting: Meeting): Promise<Sheet[]> {
    const result = await callRosterGateway<Sheet[]>(db, "sheets", { meeting: meeting.id });
    if (result.status !== 200) throw unavailable();
    return result.body.filter((sheet) => isSafeSheetTableName(sheet.table_name));
  }

  private async rosterRows(db: Query, meeting: Meeting, ids?: RecordId[]): Promise<RosterRow[]> {
    const result = await callRosterGateway<RosterRow[]>(db, "rows", { meeting: meeting.id, ids });
    if (result.status === 400 || result.status === 404) {
      if (!ids) throw missing();
      return [];
    }
    if (result.status !== 200) throw unavailable();
    return result.body;
  }

  private async row(db: Query, pass: Pass, meeting: Meeting): Promise<RosterRow | undefined> {
    return (await this.rosterRows(db, meeting, [pass.roster_row]))[0];
  }

  private async audit(db: Query, action: string, target: RecordId, actor: string) {
    await db.query("CREATE roster_meeting_audit SET action = $action, target = $target, actor = $actor;", { action, target, actor });
  }

  private async failure(database: string, db: Query, pass: Pass | undefined, hash: string, now: number, reason: VerifyFailure): Promise<never> {
    warnRosterVerifyRejected(reason);
    this.limits.fail(hash, now);
    if (!pass) {
      await this.audit(db, "verify_failed", new RecordId(PASS_TABLE, "unknown"), "anonymous");
    } else {
      const previousWindow = dateTimeTimestamp(pass.failure_window_at);
      const inWindow = previousWindow > now - WINDOW;
      const failures = inWindow ? pass.failure_count + 1 : 1;
      await db.query(`
        BEGIN TRANSACTION;
        UPDATE $id SET failure_count = $failures, last_attempt_at = $at, failure_window_at = $window, locked_until = $until;
        CREATE roster_meeting_audit SET action = "verify_failed", target = $id, actor = $actor;
        COMMIT TRANSACTION;
      `, {
        id: pass.id, failures, at: new DateTime(new Date(now)), window: new DateTime(new Date(inWindow ? previousWindow : now)),
        until: failures >= 5 ? new DateTime(new Date(now + LOCK)) : undefined, actor: rosterSubject(pass.id),
      });
      this.events.publish(database, String(pass.meeting), "admin");
    }
    throw rosterDenied();
  }

  async inspectPassStatus(plaintext: string, source: string): Promise<PassStatus> {
    const pepper = this.assertEnabled();
    this.limits.startSource(source, this.now());
    const invalid: PassStatus = { status: "invalid", message: "该参会凭证无效或已过期，请核对主持人发送的完整链接" };
    const slug = passPattern.exec(plaintext)?.[1];
    const workspace = slug && await this.resolveWorkspace(slug);
    if (!workspace) return invalid;
    const db = await this.getSession(workspace.dbName);
    const [pass] = statement<Pick<Pass, "meeting" | "status" | "lease_state" | "expires_at">>(await db.query(
      "SELECT meeting, status, lease_state, expires_at FROM roster_meeting_pass WHERE pass_hash = $hash LIMIT 1; /* redact */",
      { hash: hashToken(plaintext, pepper) },
    ));
    if (!pass) return invalid;
    if (pass.status === "revoked" || pass.lease_state === "kicked") return { status: "revoked", message: passRevokedMessage };
    const [meeting] = statement<Pick<Meeting, "title" | "status" | "scheduled_at" | "ends_at">>(await db.query(
      "SELECT title, status, scheduled_at, ends_at FROM $meeting;", { meeting: pass.meeting },
    ));
    if (!meeting) return invalid;
    const summary = { title: meeting.title, scheduledAt: toIsoDateTimeString(meeting.scheduled_at) ?? undefined };
    const now = this.now();
    if (!this.open(meeting, now)) return { status: "closed", ...summary, message: meetingClosedMessage };
    if (dateTimeTimestamp(pass.expires_at) <= now) return invalid;
    return { status: "open", ...summary };
  }

  async verify(input: { pass: string; code: string; check?: string; slot?: string }, source: string, userAgent = "") {
    const pepper = this.assertEnabled();
    const hash = hashToken(input.pass, pepper);
    this.limits.start(source, hash, this.now());
    const slug = passPattern.exec(input.pass)?.[1];
    const workspace = slug && await this.resolveWorkspace(slug);
    if (!slug || !workspace) {
      warnRosterVerifyRejected(slug ? "workspace_missing" : "invalid_pass");
      this.limits.fail(hash, this.now());
      throw rosterDenied();
    }
    const database = workspace.dbName;
    return this.withWorkspace(database, async () => {
      const db = await this.getSession(database);
      const now = this.now();
      this.limits.check(hash, now);
      const [pass] = statement<Pass>(await db.query("SELECT * FROM roster_meeting_pass WHERE pass_hash = $hash LIMIT 1;", { hash }));
      if (dateTimeTimestamp(pass?.locked_until) > now) throw rateLimited("pass_rate_limited");
      const salt = pass?.code_hash.split(".")[0] || "invalid";
      const correct = safeTextEqual(codeDigest(input.code, pepper, salt), pass?.code_hash ?? "invalid");
      if (!pass) return this.failure(database, db, pass, hash, now, "pass_not_found");
      const meeting = await this.meeting(db, pass.meeting);
      if (meeting?.status === "closed" && correct && pass.status === "active" && pass.lease_state !== "kicked") {
        throw new HttpError(410, "meeting_closed", meetingClosedMessage);
      }
      if (pass.status !== "active" || pass.lease_state === "kicked" || dateTimeTimestamp(pass.expires_at) <= now) {
        return this.failure(database, db, pass, hash, now, "pass_inactive");
      }
      if (!meeting || !this.open(meeting, now)) return this.failure(database, db, pass, hash, now, "meeting_closed");
      const row = await this.row(db, pass, meeting);
      const name = fieldText(row?.name);
      if (!name) return this.failure(database, db, pass, hash, now, "row_missing");
      if (!correct) return this.failure(database, db, pass, hash, now, "code_mismatch");
      if (meeting.check_field) {
        const expected = checkText(row?.check_value, meeting.check_mode);
        if (!expected || !safeTextEqual(expected, checkText(input.check, meeting.check_mode))) {
          return this.failure(database, db, pass, hash, now, "check_mismatch");
        }
      }
      if (meeting.room_id && this.media?.isRosterLocked(database, meeting.room_id)) {
        warnRosterVerifyRejected("room_locked");
        throw rosterRoomLocked();
      }
      const current = Boolean(pass.lease_session && dateTimeTimestamp(pass.lease_expires_at) > now);
      const subject = rosterSubject(pass.id);
      if (meeting.concurrency === "reject" && current) {
        warnRosterVerifyRejected("concurrent_session");
        await this.audit(db, "rejected_concurrent", pass.id, subject);
        throw new HttpError(409, "meeting-roster-concurrent", "此参会凭证已有活动会话");
      }
      const voterStanding = await this.voterStanding(database, db, meeting, pass.roster_row);
      const exp = Math.min(now + SESSION_TTL, dateTimeTimestamp(pass.expires_at), dateTimeTimestamp(meeting.ends_at) || Infinity);
      let state: "waiting" | "admitted" = meeting.admission === "waiting" ? "waiting" : "admitted";
      const session = generateToken();
      const generation = pass.lease_generation + 1;
      try {
        await db.query(`
          BEGIN TRANSACTION;
          IF !(SELECT VALUE id FROM $meeting WHERE status = "open" AND (ends_at = NONE OR ends_at > $at))[0] {
            THROW "roster-pass-conflict";
          };
          LET $updated = UPDATE $id SET lease_generation = $generation, lease_session = $leaseId,
            lease_state = $state, lease_expires_at = $deadline, lease_verified_at = $at, opened_at = opened_at ?? $at,
            failure_count = 0, last_attempt_at = NONE, failure_window_at = NONE, locked_until = NONE
            WHERE status = "active" AND lease_generation = $previous AND expires_at > $at RETURN id;
          IF array::len($updated) != 1 { THROW "roster-pass-conflict"; };
          CREATE roster_meeting_audit SET action = "verify_ok", target = $id, actor = $subject;
          CREATE roster_meeting_event SET meeting = $meeting, pass = $id, subject = $row, kind = "verified", name = $name, at = $at;
          IF $current {
            CREATE roster_meeting_audit SET action = "replaced", target = $id, actor = $subject;
            CREATE roster_meeting_event SET meeting = $meeting, pass = $id, subject = $row, kind = "replaced", at = $at;
          };
          COMMIT TRANSACTION;
        `, {
          meeting: meeting.id, id: pass.id, row: pass.roster_row, name, previous: pass.lease_generation, subject, current,
          generation, leaseId: session, state, at: new DateTime(new Date(now)),
          deadline: new DateTime(new Date(state === "waiting" ? Math.min(exp, now + WINDOW) : exp)),
        });
        if (state === "admitted") await this.rememberVoter(database, String(meeting.id), String(pass.id));
      } catch (cause) {
        // 到期后表权限拒绝普通核验。到期前已入场的同一凭证可续期会话，用于完成已发布的表决。
        if (!await this.settlement?.ballots.renewLease(database, String(meeting.id), {
          pass: pass.id, subject: pass.roster_row, generation: pass.lease_generation, session, until: new DateTime(new Date(exp)),
          actor: subject, name, replaced: current,
        })) writeError(cause);
        state = "admitted";
      }
      this.events.publish(database, String(meeting.id), { targetPassId: String(pass.id) });
      await this.appendEvidence(database, String(meeting.id), recordDigest(String(pass.id), String(generation), "verified"), "verified", now, {
        subject: String(pass.roster_row), name, passDigest: hash,
        networkDigest: signPayload(`evidence:${database}:${source}`, pepper),
        clientDigest: signPayload(`evidence:${database}:${userAgent.slice(0, 512)}`, pepper),
      });
      if (current) await this.appendEvidence(database, String(meeting.id),
        recordDigest(String(pass.id), String(generation), "superseded"), "superseded", now,
        { subject: String(pass.roster_row), generation });
      if (pass.lease_session && meeting.room_id) await this.media?.dropRoster(database, meeting.room_id, subject);
      this.limits.success(hash);
      const meetingId = String(meeting.id);
      const payload = Buffer.from(JSON.stringify({
        slug, meeting: meetingId, pass: String(pass.id), generation, session, exp, slot: input.slot,
      } satisfies Cookie)).toString("base64url");
      return { cookie: `${payload}.${signPayload(payload, pepper)}`, maxAge: Math.floor((exp - now) / 1000), state, title: meeting.title, name,
        identityHint: formatIdentityHint(row?.check_value, String(pass.id)),
        meetingId, check_label: meeting.check_label, recording: this.evidence ? true : undefined, voterStanding } as const;
    });
  }

  private readCookie({ raw, meetingId, slot }: RosterSessionCookie): Cookie {
    const pepper = this.assertEnabled();
    if (!raw || raw.length > 2048) throw rosterDenied();
    const [payload, signature, trailing] = raw.split(".");
    if (!payload || !signature || trailing !== undefined || !verifySignature(payload, signature, pepper)) throw rosterDenied();
    let body: unknown;
    try { body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown; }
    catch { throw rosterDenied(); }
    const parsed = cookieSchema.safeParse(body);
    if (!parsed.success || parsed.data.exp <= this.now() || parsed.data.slot !== slot
      || (meetingId !== undefined && parsed.data.meeting !== meetingId)) throw rosterDenied();
    return parsed.data;
  }

  cookieMeetingId(cookie: RosterSessionCookie) {
    return this.readCookie(cookie).meeting;
  }

  async streamIdentity(input: RosterSessionCookie): Promise<RosterCreditorStream> {
    const { slug, meeting, pass, generation, session, exp, slot } = this.readCookie(input);
    const workspace = await this.resolveWorkspace(slug);
    if (!workspace) throw rosterDenied();
    return { role: "creditor", database: workspace.dbName, meetingId: meeting, passId: pass, generation, session, expiresAt: exp, slot };
  }

  async assertStreamSession(identity: RosterCreditorStream) {
    await this.withIdentity(identity, async ({ state }) => {
      if (state !== "admitted" && state !== "waiting") throw rosterDenied();
    });
  }

  private async withSession<T>(cookie: RosterSessionCookie, run: (data: SessionContext) => Promise<T>) {
    return this.withIdentity(await this.streamIdentity(cookie), run);
  }

  private withIdentity<T>(identity: RosterCreditorStream, run: (data: SessionContext) => Promise<T>) {
    const { database, passId, meetingId, generation, session, expiresAt } = identity;
    return this.withWorkspace(database, async () => {
      if (expiresAt <= this.now()) throw rosterDenied();
      const db = await this.getSession(database);
      const pass = await this.pass(db, record(PASS_TABLE, passId));
      const meeting = pass && String(pass.meeting) === meetingId && await this.meeting(db, pass.meeting);
      if (!pass || !meeting || expiresAt <= this.now()) throw rosterDenied();
      const row = await this.row(db, pass, meeting);
      const name = row && fieldText(row.name);
      let state: LeaseState | "replaced" | "revoked";
      if (!this.open(meeting) || pass.status !== "active" || dateTimeTimestamp(pass.expires_at) <= this.now() || !name) state = "revoked";
      else if (pass.lease_session !== session) state = "replaced";
      else if (pass.lease_state === "kicked") state = "kicked";
      else if (!pass.lease_state || pass.lease_generation !== generation || dateTimeTimestamp(pass.lease_expires_at) <= this.now()) state = "revoked";
      else state = pass.lease_state;
      const canReadReceipt = pass.status === "active" && pass.lease_state === "admitted"
        && pass.lease_session === session && pass.lease_generation === generation;
      const identityHint = formatIdentityHint(row?.check_value, String(pass.id));
      return run({ db, database, meeting, pass, state, name: name || "", identityHint, canReadReceipt, expiresAt });
    });
  }

  private async readSession({ db, database, state, meeting, pass, name, identityHint, canReadReceipt, expiresAt }: SessionContext, includePolls: boolean) {
    const standingVisible = state === "waiting" || state === "admitted" || (meeting.status === "closed" && canReadReceipt);
    const voterStanding = standingVisible ? await this.voterStanding(database, db, meeting, pass.roster_row) : undefined;
    return {
      state, meetingId: String(meeting.id), title: meeting.title, name, identityHint, check_label: meeting.check_label,
      ended: meeting.status === "closed" ? true : undefined,
      canReadReceipt: meeting.status === "closed" && canReadReceipt ? true : undefined,
      recording: this.evidence && this.open(meeting) ? true : undefined,
      recordingInterrupted: meeting.room_id && this.media?.isRecordingInterrupted?.(database, meeting.room_id) ? true : undefined,
      voterStanding,
      focus: state === "admitted" && meeting.room_id ? this.media?.rosterFocus(database, meeting.room_id) : undefined,
      transcribing: state === "admitted" && meeting.room_id && this.media?.isTranscribing?.(database, meeting.room_id) ? true : undefined,
      transcriptionPaused: state === "admitted" && meeting.room_id && this.media?.isTranscriptionPaused?.(database, meeting.room_id) ? true : undefined,
      ...(includePolls && canReadReceipt ? { polls: await participantPolls(db, meeting, pass.roster_row) } : {}),
      maxAge: Math.floor((expiresAt - this.now()) / 1000),
    } as const;
  }

  session(cookie: RosterSessionCookie, includePolls = false) {
    return this.withSession(cookie, (data) => this.readSession(data, includePolls));
  }

  streamSession(identity: RosterCreditorStream) {
    return this.withIdentity(identity, async (data) => {
      const { pass, meeting, expiresAt } = data;
      const now = this.now();
      const { maxAge: _maxAge, polls = [], ...session } = await this.readSession(data, true);
      return {
        frame: { type: "snapshot", session, polls } as const,
        terminal: Boolean(session.ended) || (session.state !== "waiting" && session.state !== "admitted"),
        refreshAt: nextRefresh(now, [
          expiresAt, dateTimeTimestamp(pass.lease_expires_at), dateTimeTimestamp(pass.expires_at),
          dateTimeTimestamp(meeting.ends_at), ...polls.map(({ deadline }) => Date.parse(deadline ?? "")),
        ]),
      };
    });
  }

  credentials(cookie: RosterSessionCookie, consent = false) {
    return this.withSession(cookie, (data) => this.readCredentials(data, consent));
  }

  streamCredentials(identity: RosterCreditorStream, consent: boolean) {
    return this.withIdentity(identity, (data) => this.readCredentials(data, consent));
  }

  private async readCredentials({ database, meeting, pass, state, name }: SessionContext, consent: boolean) {
    if (state !== "admitted" || !pass.lease_session) throw rosterDenied();
    if (this.settlement) await this.allowExisting(database, meeting, pass);
    if (!meeting.room_id || !this.media?.hasRosterRoom(database, meeting.room_id)) throw noRoom();
    if (this.evidence && !consent) {
      throw new HttpError(403, "meeting-recording-consent-required", "入场前必须确认会议存证录制告知");
    }
    const credentials = await this.media.rosterCredentials({
      workspace: database, subject: rosterSubject(pass.id), name, expiresAt: dateTimeTimestamp(pass.lease_expires_at),
    }, meeting.room_id, pass.lease_session, consent, pass.lease_generation);
    return { ...credentials, meetingId: String(meeting.id) };
  }

  raiseHand(cookie: RosterSessionCookie) {
    return this.withSession(cookie, async ({ database, meeting, pass, state }) => {
      await this.assertWorkspaceWritable(database);
      if (state !== "admitted" || !pass.lease_session) throw rosterDenied();
      if (!meeting.room_id || !this.media?.hasRosterRoom(database, meeting.room_id)) throw noRoom();
      await this.media.raiseRosterHand(database, meeting.room_id, rosterSubject(pass.id), pass.lease_session);
      this.events.publish(database, String(meeting.id), "admin");
    });
  }

  polls(cookie: RosterSessionCookie) {
    return this.withSession(cookie, async ({ db, meeting, pass, canReadReceipt }) => {
      if (!canReadReceipt) throw rosterDenied();
      return { meetingId: String(meeting.id), polls: await participantPolls(db, meeting, pass.roster_row) };
    });
  }

  vote(cookie: RosterSessionCookie, poll: string, input: Parameters<typeof castVote>[5]) {
    return this.withSession(cookie, async ({ db, database, meeting, pass, state, name, canReadReceipt }) => {
      if (!canReadReceipt || (state !== "admitted" && this.open(meeting))) throw rosterDenied();
      const onSaved = async (ballot: Ballot, version: string) => {
        this.events.publish(database, String(meeting.id), { targetPassId: String(pass.id) });
        await this.appendEvidence(database, String(meeting.id), String(ballot.id), "ballot", dateTimeTimestamp(ballot.at), {
            subject: String(pass.roster_row), name: ballot.name, poll, version, revision: ballot.revision,
            option: ballot.choice, note: ballot.note ?? null, weight: String(ballot.weight),
          });
      };
      const saved = await this.castOrdinaryVote(database, () => castVote(db, meeting, pass, name, poll, input, onSaved))
        .catch(async (error: unknown) => {
          // 到期前后瞬间的提交也走这里。只有自然到期且快照一致时才能继续。
          const ballots = this.settlement?.ballots;
          if (!ballots || !(error instanceof HttpError) || error.code !== WORKSPACE_READ_ONLY) throw error;
          return castVote(db, meeting, pass, name, poll, input, onSaved, async (write) => {
            if (!await ballots.cast(database, String(meeting.id), write)) throw error;
          });
        });
      return { ...saved, meetingId: String(meeting.id) } as const;
    });
  }

  private async castOrdinaryVote<T>(database: string, write: () => Promise<T>): Promise<T> {
    await this.assertWorkspaceWritable(database);
    return write();
  }

  voteReceipt(cookie: RosterSessionCookie, poll: string) {
    return this.withSession(cookie, async ({ db, database, meeting, pass, canReadReceipt }) => {
      if (!canReadReceipt) throw rosterDenied();
      // 计票依据暂不可读时仍可取得回执，按当前口径说明。
      const frozen = await this.settlement?.ballots.frozen(database, String(meeting.id)).catch(() => []);
      const archived = await this.archivedBasis(database, db, meeting).catch(() => undefined);
      return receipt(db, meeting, pass.roster_row, poll, archived?.frozen ?? (meeting.corrected_at ? [] : frozen), archived?.basis);
    });
  }

  private async readStatements(db: Query, meeting: Meeting, passId?: RecordId): Promise<RosterStatementView[]> {
    const sql = passId
      ? "SELECT * FROM roster_meeting_statement WHERE meeting = $meeting AND pass = $pass ORDER BY created_at, id;"
      : "SELECT * FROM roster_meeting_statement WHERE meeting = $meeting ORDER BY created_at, id;";
    return statement<StatementRow>(await db.query(sql, { meeting: meeting.id, ...(passId ? { pass: passId } : {}) }))
      .map(statementView);
  }

  creditorStatements(cookie: RosterSessionCookie) {
    return this.withSession(cookie, async ({ db, meeting, pass, canReadReceipt }) => {
      if (!canReadReceipt) throw rosterDenied();
      return { meetingId: String(meeting.id), statements: await this.readStatements(db, meeting, pass.id) };
    });
  }

  submitStatement(
    cookie: RosterSessionCookie,
    input: { kind: "question" | "statement"; content: string; requestId?: string },
  ) {
    return this.withSession(cookie, async ({ db, database, meeting, pass, state, name }) => {
      await this.assertWorkspaceWritable(database);
      if (!this.open(meeting)) {
        throw new HttpError(409, "meeting-roster-closed", "会议已结束，无法继续提交书面发言或提问");
      }
      if (state !== "admitted") throw rosterDenied();
      const content = input.content.trim();
      if (!content || content.length > 2000) throw invalid();
      const now = this.now();
      this.statementLimits.consume(String(pass.id), now);
      const row = await this.row(db, pass, meeting);
      const identityHint = formatIdentityHint(row?.check_value, String(pass.id));
      const statementId = new RecordId(
        "roster_meeting_statement",
        input.requestId ? recordDigest(String(pass.id), input.requestId) : crypto.randomUUID(),
      );
      try {
        await db.query(`
          BEGIN TRANSACTION;
          IF !(SELECT VALUE id FROM $meeting WHERE status = "open" AND (ends_at = NONE OR ends_at > $at))[0] {
            THROW "roster-statement-closed";
          };
          IF !(SELECT VALUE id FROM $pass WHERE meeting = $meeting AND status = "active"
            AND lease_state = "admitted" AND lease_generation = $generation
            AND lease_expires_at > $at AND expires_at > $at)[0] {
            THROW "roster-statement-denied";
          };
          IF !record::exists($id) {
            CREATE $id SET meeting = $meeting, pass = $pass, attendee_name = $name,
              identity_hint = $identityHint, kind = $kind, content = $content, created_at = $at;
          };
          COMMIT TRANSACTION;
        `, {
          id: statementId,
          meeting: meeting.id,
          pass: pass.id,
          generation: pass.lease_generation,
          name,
          identityHint,
          kind: input.kind,
          content,
          at: new DateTime(new Date(now)),
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "";
        if (message.includes("roster-statement-closed")) {
          throw new HttpError(409, "meeting-roster-closed", "会议已结束，无法继续提交书面发言或提问");
        }
        if (message.includes("roster-statement-denied")) throw rosterDenied();
        writeError(cause);
      }
      const [saved] = statement<StatementRow>(await db.query("SELECT * FROM $id;", { id: statementId }));
      if (!saved) throw conflict();
      this.events.publish(database, String(meeting.id), "admin");
      await this.appendEvidence(database, String(meeting.id), String(statementId), "statement", now, {
        subject: String(pass.roster_row),
        pass: String(pass.id),
        kind: saved.kind,
        identityHint: saved.identity_hint,
        content: saved.content,
      });
      return { meetingId: String(meeting.id), statement: statementView(saved) };
    });
  }

  hostStatements(database: string, meetingId: string) {
    this.assertEnabled();
    return this.withWorkspace(database, async () => {
      const db = await this.getSession(database);
      return this.readStatements(db, await this.requireMeeting(db, meetingId));
    });
  }

  hostPolls(database: string, meetingId: string) {
    return this.withWorkspace(database, async () => {
      const db = await this.getSession(database);
      return voteResultsWithAttendance(db, await this.requireMeeting(db, meetingId), this.now());
    });
  }

  /** 固定的计票依据：到期前快照，以及归档采用的人员、权重和规则。更正过的会议返回最新版本。 */
  async votingBasis(database: string, meetingId: string) {
    this.assertEnabled();
    const db = await this.getSession(database);
    const meeting = await this.requireMeeting(db, meetingId);
    const archived = await this.archivedBasis(database, db, meeting);
    return { frozen: archived?.frozen ?? await this.settlement?.ballots.frozen(database, String(meeting.id)) ?? [], archived: archived?.basis };
  }

  /** 每次归档或更正都会更新归档时间，据此区分缓存的版本。旧归档没有依据。 */
  private async archivedBasis(database: string, db: Query, meeting: Meeting): Promise<FixedTally | undefined> {
    if (!isFinallyArchived(meeting)) return undefined;
    const key = JSON.stringify([database, String(meeting.id), dateTimeTimestamp(meeting.archived_at)]);
    const cached = this.archivedBases.get(key);
    if (cached) return cached;
    const found = await readArchivedTally(db, meeting, await this.settlement?.ballots.frozen(database, String(meeting.id)) ?? []);
    if (!found || "legacy" in found) return undefined;
    this.archivedBases.set(key, found);
    if (this.archivedBases.size > 8) this.archivedBases.delete(this.archivedBases.keys().next().value!);
    return found;
  }

  /** 已归档会议的本人表决权口径沿用首次归档的依据。依据不可读时不展示，避免给出另一个口径。 */
  private async voterStanding(database: string, db: Query, meeting: Meeting, subject: RecordId) {
    if (!isFinallyArchived(meeting)) return readVoterStanding(db, meeting, subject);
    let basis: ArchivedTallyBasis | undefined;
    try { basis = (await this.archivedBasis(database, db, meeting))?.basis; }
    catch { return undefined; }
    return basis ? frozenVoterStanding(basis, String(subject)) : readVoterStanding(db, meeting, subject);
  }

  /** 存证包中的差异说明。计票依据不可用时如实标注，不阻止封存。 */
  private async evidenceTallyNotices(db: Query, database: string, meeting: Meeting): Promise<EvidenceJson> {
    try {
      const frozen = await this.settlement?.ballots.frozen(database, String(meeting.id)) ?? [];
      const saved = await readArchivedTally(db, meeting, frozen);
      if (saved && "legacy" in saved) {
        return saved.legacy.flatMap(({ poll_id, legal_result }) => {
          let notice: TallyNotice | undefined;
          try { notice = legal_result ? readTallyNotice(JSON.parse(legal_result)) : undefined; } catch { /* 历史自由文本。 */ }
          return notice && poll_id ? [{ poll: poll_id, ...notice }] : [];
        }) as EvidenceJson;
      }
      const cutoff = Math.min(dateTimeTimestamp(meeting.ended_at) || this.now(), dateTimeTimestamp(meeting.ends_at) || Infinity);
      const polls = await voteResultsWithAttendance(db, meeting, saved?.original.basis.cutoff ?? cutoff);
      if (!polls.length) return [];
      // 存证包固定为首次归档的结果，之后的更正另存。
      const tally = saved ? buildArchivedMeetingTally(saved.original.basis, frozen, polls) : await readLiveTally(db, meeting, frozen, polls);
      return [...archivableTallyNotices(tally.notices)].map(([poll, notice]) => ({ poll, ...notice })) as EvidenceJson;
    } catch (error) {
      // 依赖故障交给封存任务重试；名册超限、依据被改动等业务拒绝不会自行恢复。
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      return { unavailable: error.code };
    }
  }

  liveState(actor: Actor, meetingId: string) {
    return this.readLiveState(actor, meetingId).then(({ state }) => state);
  }

  async streamMeetingId(database: string, meetingId: string) {
    return String((await this.requireMeeting(await this.getSession(database), meetingId)).id);
  }

  async streamLiveState(actor: Actor, meetingId: string) {
    const { state, refreshAt } = await this.readLiveState(actor, meetingId);
    return { frame: { type: "snapshot", state } as const, terminal: state.status === "closed" && !state.settlement_pending, refreshAt };
  }

  private readLiveState(actor: Actor, meetingId: string) {
    this.assertEnabled();
    return this.withWorkspace(actor.workspace, async () => {
      const db = await this.getSession(actor.workspace);
      const meeting = await this.requireMeeting(db, meetingId);
      const [passes, waiting, moderation, polls, statements] = await Promise.all([
        this.readPasses(db, meeting),
        meeting.admission === "waiting" ? this.readWaiting(db, meeting) : [],
        this.open(meeting) && meeting.room_id ? this.readModeration(actor, meeting).catch(() => null) : null,
        voteResultsWithAttendance(db, meeting, this.now()),
        this.readStatements(db, meeting),
      ]);
      const settlement = await this.settlement?.lookup(actor.workspace, String(meeting.id));
      const pending = Boolean(settlement?.closed_at && !settlement.completed_at);
      return {
        state: { status: meeting.status, settlement_pending: pending || undefined, room_id: meeting.room_id ?? null, passes,
          waiting: waiting.map(({ expiresAt: _expiresAt, ...entry }) => entry), moderation, polls,
          ...(statements.length ? { statements } : {}) },
        refreshAt: nextRefresh(this.now(), [
          ...(pending ? [this.now() + 5000] : []), dateTimeTimestamp(meeting.ends_at), ...waiting.map(({ expiresAt }) => expiresAt),
          ...passes.flatMap(({ expires_at, locked_until }) => [Date.parse(expires_at ?? ""), Date.parse(locked_until ?? "")]),
          ...polls.map(({ deadline }) => Date.parse(deadline ?? "")),
        ]),
      };
    });
  }

  async openPoll(actor: Actor, meetingId: string, input: Parameters<typeof publishPoll>[2]) {
    const { poll, meeting } = await this.withWorkspace(actor.workspace, async () => {
      const db = await this.getSession(actor.workspace);
      const meeting = await this.requireMeeting(db, meetingId);
      if (!meeting.room_id || !this.media?.hasRosterRoom(actor.workspace, meeting.room_id)) throw noRoom();
      this.media.assertRosterHost(actor, meeting.room_id);
      const poll = await publishPoll(db, meeting, input);
      this.events.publish(actor.workspace, String(meeting.id), "all");
      await this.appendEvidence(actor.workspace, String(meeting.id), poll.id, "poll", this.now(), {
        title: poll.title, deadline: poll.deadline, version: poll.version, options: poll.options, actor: actor.subject,
      });
      return { poll, meeting: String(meeting.id) };
    });
    // 采集不占用工作区队列，也不推翻已发布的表决。失败或超时由巡检在到期前补采。
    if (this.ballotMonitor) {
      const captured = this.ballotMonitor.published(actor.workspace, meeting);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([captured, new Promise<void>((resolve) => { timer = setTimeout(resolve, BALLOT_SNAPSHOT_WAIT); })]);
      clearTimeout(timer);
    }
    return poll;
  }

  async archiveConfig(database: string, meetingId: string) {
    const db = await this.getSession(database);
    const meeting = await this.requireMeeting(db, meetingId);
    return {
      attendanceSheet: meeting.attendance_sheet && String(meeting.attendance_sheet),
      voteSheet: meeting.vote_sheet && String(meeting.vote_sheet),
      ...(meeting.ballot_sheet ? { ballotSheet: String(meeting.ballot_sheet) } : {}),
      weightField: meeting.vote_weight_key,
      votingSettings: rosterVotingSettingsSchema.safeParse(meeting.voting_settings).data,
      ...(isFinallyArchived(meeting) ? { archived: true } : {}),
      defaults: { agenda: meeting.vote_agenda ?? [], weightField: meeting.vote_weight_key },
    };
  }

  bindArchive(database: string, db: Query, meetingId: string, input: z.infer<typeof archiveConfigSchema>) {
    return this.withWorkspace(database, () => this.bindArchiveConfig(database, db, meetingId, input, false));
  }

  provisionArchive(database: string, db: Query, meetingId: string, weightField?: string, language: "zh" | "en" = "zh") {
    return this.withWorkspace(database, async () => {
      const meeting = await this.requireMeeting(db, meetingId);
      if (meeting.archived_at) {
        return { ...await this.archiveConfig(database, meetingId), createdCount: 0 };
      }
      const roster = await this.sheet(db, meeting.roster_sheet);
      const weight = weightField ?? canonicalRosterWeightField(roster.column_defs);
      if (weight && !z.array(z.object({ key: z.string(), field_type: z.string().optional() }))
        .safeParse(roster.column_defs).data?.some((col) => col.key === weight && ["number", "decimal"].includes(col.field_type ?? ""))) {
        throw invalid();
      }
      const sheets = statement<Sheet & { label: string }>(await db.query(
        "SELECT id, workbook, label, table_name, column_defs FROM sheet WHERE workbook = $workbook AND id != $roster ORDER BY id;",
        { workbook: roster.workbook, roster: roster.id },
      ));
      const used = new Set<string>([roster.table_name]);
      const resolved: Partial<Record<ArchiveKind, string>> = {};
      const missing = [];
      for (const [kind, current] of [
        ["attendance", meeting.attendance_sheet], ["vote", meeting.vote_sheet], ["ballot", meeting.ballot_sheet],
      ] as const) {
        const spec = ARCHIVE_SHEET_SPECS[kind];
        const matching = sheets.filter((sheet) => !used.has(sheet.table_name) && matchesArchiveSheet(sheet, kind)
          && (isEntityWorkbookTable(sheet.table_name) || /^mtg_arch_[a-z0-9_]{1,54}$/u.test(sheet.table_name)));
        const reusable = matching.find((sheet) => String(sheet.id) === String(current))
          ?? matching.find((sheet) => sheet.label === spec.label)
          ?? matching.find((sheet) => sheet.label === archiveSheetLabel(kind, "en"))
          ?? matching[0];
        if (!reusable) {
          missing.push({ kind, ...spec, label: archiveSheetLabel(kind, language) });
          continue;
        }
        resolved[kind] = String(reusable.id);
        used.add(reusable.table_name);
      }
      if (missing.length > 0) {
        const result = await db.query("RETURN record::exists(workspace_resource_quota:current);");
        const legacyRecordQuota = Array.isArray(result) && result[0] === true;
        const transaction = buildCreateArchiveSheetsTransaction(String(roster.workbook), missing, { legacyRecordQuota: legacyRecordQuota === true });
        const system = this.getSystemWorkbookSession(database);
        try {
          await system.query("RETURN true;");
          await retryAtomicConflict(() => db.query(transaction.ddl, transaction.bindings));
          await retryAtomicConflict(() => system.query(transaction.createSheets, transaction.bindings));
        } catch (cause) { writeError(cause); }
        Object.assign(resolved, transaction.createdIds);
      }
      const { attendance, vote, ballot } = resolved;
      if (!attendance || !vote || !ballot) throw conflict();
      return {
        ...await this.bindArchiveConfig(database, db, meetingId, { attendanceSheet: attendance, voteSheet: vote, ballotSheet: ballot, weightField: weight }, true),
        createdCount: missing.length,
      };
    });
  }

  private async bindArchiveConfig(database: string, db: Query, meetingId: string, input: z.infer<typeof archiveConfigSchema>, system: boolean) {
      const meeting = await this.requireMeeting(db, meetingId);
      if (meeting.archived_at && (String(meeting.attendance_sheet) !== input.attendanceSheet
        || String(meeting.vote_sheet) !== input.voteSheet
        || String(meeting.ballot_sheet ?? "") !== (input.ballotSheet ?? ""))) {
        throw new HttpError(409, "meeting-archive-already-written", "已有归档记录，不能更换归档工作表");
      }
      const [roster, attendance, vote, ballot] = await Promise.all([
        this.sheet(db, meeting.roster_sheet),
        this.sheet(db, record("sheet", input.attendanceSheet)),
        this.sheet(db, record("sheet", input.voteSheet)),
        input.ballotSheet ? this.sheet(db, record("sheet", input.ballotSheet)) : Promise.resolve(undefined),
      ]);
      verifyArchiveSheets(roster, attendance, vote, input.weightField, ballot);
      if (!system && [[attendance, meeting.attendance_sheet], [vote, meeting.vote_sheet], [ballot, meeting.ballot_sheet]]
        .some(([sheet, current]) => sheet && "table_name" in sheet && String(sheet.id) !== String(current) && !isEntityWorkbookTable(sheet.table_name))) {
        throw new HttpError(400, "sheet-binding-quota-counted-entity-required", "请通过一键创建绑定系统归档表");
      }
      try {
        const updated = statement<RecordId>(await db.query(`
          UPDATE $id SET attendance_sheet = $attendance, vote_sheet = $vote, ballot_sheet = $ballot, vote_weight_key = $weight
          WHERE roster_sheet = $roster AND (archived_at = NONE OR (attendance_sheet = $attendance AND vote_sheet = $vote AND ballot_sheet = $ballot)) RETURN VALUE id;
        `, {
          id: meeting.id, roster: roster.id, attendance: attendance.id, vote: vote.id,
          ballot: ballot?.id, weight: input.weightField ?? canonicalRosterWeightField(roster.column_defs),
        }));
        if (updated.length !== 1) throw conflict();
      } catch (cause) { writeError(cause); }
      return this.archiveConfig(database, meetingId);
  }

  private async snapshotRoster(db: Query, meeting: Meeting): Promise<ExpectedSubject[]> {
    const subjects = await this.rosterRows(db, meeting);
    if (subjects.length > MAX_VOTING_ROSTER) {
      throw new HttpError(409, "meeting-archive-roster-limit", "此会议名册超过归档人数上限，请缩小名册范围");
    }
    return subjects.map((subject) => ({ subject: String(subject.id), name: fieldText(subject.name) }));
  }

  /** 并发归档只保留先提交的计票依据，后到的一方改用它重新生成。 */
  private async writeArchive(db: Query, database: string, meeting: Meeting, settlementWrite?: (body: Record<string, unknown>) => Promise<void>, retentionLimit?: number) {
    for (let attempt = 1; ; attempt++) {
      try { return await this.writeArchiveOnce(db, database, meeting, settlementWrite, retentionLimit); }
      catch (error) {
        if (attempt === 3 || !(error instanceof HttpError) || error.code !== "meeting-archive-conflict") throw error;
        meeting = await this.requireMeeting(db, String(meeting.id));
      }
    }
  }

  private async writeArchiveOnce(db: Query, database: string, meeting: Meeting, settlementWrite?: (body: Record<string, unknown>) => Promise<void>, retentionLimit?: number,
    corrected?: { tally: Pick<FixedTally, "basis" | "frozen" | "version">; write: CorrectionWrite }) {
    if (!meeting.attendance_sheet || !meeting.vote_sheet) {
      throw new HttpError(409, "meeting-archive-not-bound", "请先绑定签到和表决工作表");
    }
    if (meeting.status === "open" && !meeting.room_id) throw noRoom();
    if (meeting.room_id && this.media?.flushRosterEvents && !await this.media.flushRosterEvents(meeting.room_id)) {
      throw new HttpError(503, "meeting-archive-timeline-pending", "会议流水尚未保存完成，请稍后重试归档");
    }
    const sheets = new Map((await this.boundSheets(db, meeting)).map((sheet) => [String(sheet.id), sheet]));
    const roster = sheets.get(String(meeting.roster_sheet));
    const attendance = sheets.get(String(meeting.attendance_sheet));
    const vote = sheets.get(String(meeting.vote_sheet));
    const ballot = meeting.ballot_sheet ? sheets.get(String(meeting.ballot_sheet)) : undefined;
    if (!roster || !attendance || !vote || (meeting.ballot_sheet && !ballot)) throw missing();
    verifyArchiveSheets(roster, attendance, vote, undefined, ballot);
    const frozen = await this.settlement?.ballots.frozen(database, String(meeting.id)) ?? [];
    const archived = await readArchivedTally(db, meeting, frozen);
    const sheetsWritten = { attendanceSheet: String(attendance.id), voteSheet: String(vote.id), ...(ballot ? { ballotSheet: String(ballot.id) } : {}) };
    if (archived && "legacy" in archived) {
      // 旧归档没有保存计票依据，只能原样保留。统计行缺失时不能用当前数据补算。
      const kept = new Set(archived.legacy.map(({ poll_id, option }) => JSON.stringify([poll_id, option])));
      const complete = (await pollsForMeeting(db, meeting)).every((poll) => poll.options.every(({ key }) => kept.has(JSON.stringify([String(poll.id), key]))));
      if (!complete) throw new HttpError(409, "meeting-archive-incomplete", "首次归档的表决统计不完整，不能用当前数据补算，请从备份恢复归档表后重试");
      // 收尾仍需登记归档完成，但不改动已有的行。
      await settlementWrite?.({ meeting: meeting.id, mode: "write", entries: [], subjects: meeting.roster_snapshot ?? [],
        attendance: { id: attendance.id, table: attendance.table_name }, vote: { id: vote.id, table: vote.table_name },
        ...(ballot ? { ballot: { id: ballot.id, table: ballot.table_name } } : {}) });
      return sheetsWritten;
    }
    const subjects = meeting.roster_snapshot ?? await this.snapshotRoster(db, meeting);
    const checkValues = ballot && meeting.check_field
      ? await this.checkValuesBySubject(db, meeting, subjects.map(({ subject }) => record(roster.table_name, subject)))
      : undefined;
    const cutoff = archived?.basis.cutoff ?? Math.min(this.now(), dateTimeTimestamp(meeting.ended_at) || Infinity, dateTimeTimestamp(meeting.ends_at) || Infinity, retentionLimit ?? Infinity);
    if (corrected && archived?.digest !== corrected.write.base_digest) throw staleCorrection();
    return archiveMeeting(db, meeting, { attendance, vote, ballot }, subjects, cutoff, await this.readQuota(database), checkValues, settlementWrite,
      frozen, archived && corrected ? { ...archived, ...corrected.tally } : archived, corrected?.write);
  }

  private async planResultCorrection(db: Query, database: string, meeting: Meeting, input: CorrectionPreviewInput) {
    const settling = await this.settlement?.lookup(database, String(meeting.id));
    if (settling?.closed_at && !settling.completed_at) {
      throw new HttpError(409, "meeting-correction-settling", "会议正在保存归档和存证，请稍后再更正");
    }
    const current = await readCorrectable(db, meeting, await this.settlement?.ballots.frozen(database, String(meeting.id)) ?? [], input.baseVersion);
    const polls = await voteResultsWithAttendance(db, meeting, current.basis.cutoff);
    const at = new Date(this.now());
    return { current, at, ...planCorrection(current, polls, input.changes, at.toISOString()) };
  }

  /** 只计算更正前后的结果，不写入。 */
  previewCorrection(actor: Actor, meetingId: string, input: CorrectionPreviewInput) {
    this.assertEnabled();
    return this.withWorkspace(actor.workspace, async () => {
      await this.assertWorkspaceWritable(actor.workspace);
      const db = await this.getSession(actor.workspace);
      const { outcome: { changes: _changes, ...outcome }, digest } = await this.planResultCorrection(db, actor.workspace, await this.requireMeeting(db, meetingId), input);
      return { ...outcome, baseVersion: input.baseVersion, digest };
    });
  }

  /** 每次更正写入一个新版本，并在同一事务内按新版本改写归档表。 */
  async correctResult(actor: Actor, meetingId: string, input: CorrectionSubmitInput) {
    this.assertEnabled();
    const saved = await this.withWorkspace(actor.workspace, async () => {
      const db = await this.getSession(actor.workspace);
      for (let attempt = 1; ; attempt++) {
        await this.assertWorkspaceWritable(actor.workspace);
        const meeting = await this.requireMeeting(db, meetingId);
        const { current, at, version, next, outcome, digest } = await this.planResultCorrection(db, actor.workspace, meeting, input);
        if (digest !== input.digest) throw previewChanged();
        // 先排队再写入，保证生效的更正一定会另存；未写成的任务到期后自行结束。
        if (attempt === 1 && this.evidence && meeting.room_id) {
          await this.evidenceJobs?.enqueue({ kind: "correction", workspace: actor.workspace, meeting: String(meeting.id),
            room: `${version}:${digest}`, actor: actor.subject, at: at.toISOString() });
        }
        try {
          await this.writeArchiveOnce(db, actor.workspace, meeting, undefined, undefined, {
            tally: { ...next, version: current.version },
            write: { version, base_digest: current.digest, digest, reason: input.reason, outcome: JSON.stringify(outcome),
              corrected_by: actor.subject, corrected_by_name: actor.name, corrected_at: new DateTime(at) },
          });
          return { version, correctedAt: at.toISOString(), meeting: String(meeting.id) };
        } catch (error) {
          // 并发更正或重新归档：重读后版本已变则提示刷新，否则重试。
          if (attempt === 3 || !(error instanceof HttpError) || error.code !== "meeting-archive-conflict") throw error;
        }
      }
    });
    this.events.publish(actor.workspace, saved.meeting, "all");
    this.wakeEvidence();
    return { version: saved.version, correctedAt: saved.correctedAt };
  }

  /** 全部更正版本。首次归档的结果即第 2 版的「更正前」。 */
  async corrections(database: string, meetingId: string) {
    this.assertEnabled();
    const db = await this.getSession(database);
    const meeting = await this.requireMeeting(db, meetingId);
    const { evidence } = this;
    const saved = await readCorrections(db, meeting.id);
    if (!evidence || !meeting.room_id || !saved.length) return saved.map(correctionView);
    const deletion = await evidence.deletionState(database, String(meeting.id)).catch(() => undefined);
    return Promise.all(saved.map(async (row) => {
      if (deletion) return { ...correctionView(row), evidence: { recorded: false, deletion } };
      // 存证域暂不可读时仍可查看版本，记录状态显示为未确认。
      const record = await evidence.readCorrection(database, String(meeting.id), row.version).catch(() => null);
      return { ...correctionView(row), evidence: record ? { recorded: true, root: record.originalPackage.root } : { recorded: false } };
    }));
  }

  async correctionEvidence(database: string, meetingId: string, version: number) {
    this.assertEnabled();
    const db = await this.getSession(database);
    const meeting = await this.requireMeeting(db, meetingId);
    const record = await this.evidence?.correction(database, String(meeting.id), version);
    if (!record) throw new HttpError(404, "meeting-correction-record-missing", "该版本的更正记录尚未保存");
    return record;
  }

  private async finalizeCorrection({ workspace, meeting, room, at }: EvidenceJob) {
    const { evidence } = this;
    if (!evidence) throw unavailable();
    const db = await this.getSession(workspace);
    const saved = await readCorrections(db, (await this.requireMeeting(db, meeting)).id);
    const [version = "", digest] = room.split(":");
    if (!saved.some((row) => row.digest === digest)) {
      if (saved.some((row) => row.version >= Number(version)) || this.now() - Date.parse(at) > 10 * 60_000) return;
      throw conflict();
    }
    await saveCorrectionEvidence(evidence, workspace, meeting, saved);
  }

  archive(actor: Actor, meetingId: string) {
    return this.withWorkspace(actor.workspace, async () => {
      const db = await this.getSession(actor.workspace);
      const meeting = await this.requireMeeting(db, meetingId);
      if (meeting.room_id && this.media?.hasRosterRoom(actor.workspace, meeting.room_id)) this.media.assertRosterHost(actor, meeting.room_id);
      return this.writeArchive(db, actor.workspace, meeting);
    });
  }

  private async sealEvidence(workspace: string, meetingId: string, media: ReadonlyMap<string, EvidenceArtifact>, project?: (projection: EvidenceProjectionInput) => Promise<void>) {
    const evidence = this.evidence;
    if (!evidence) throw noRoom();
    return this.withWorkspace(workspace, async () => {
      const db = await this.getSession(workspace);
      const meeting = await this.requireMeeting(db, meetingId);
      const endedAt = toIsoDateTimeString(meeting.ended_at);
      if (!endedAt || meeting.status !== "closed") throw conflict();
      // 取消发布凭据可晚到。可读产物使用已确定的录制结果，原始通知保留在账本。
      const events = (await evidence.events(workspace, meetingId)).filter(({ kind }) => kind !== "track-unpublished");
      const converted = JSON.parse(JSON.stringify((await voteResults(db, meeting))
        // 权重列标记只供计票比较，存证包格式保持不变。
        .map(({ weighted: _weighted, ...poll }) => poll))) as EvidenceJson;
      const artifacts = new Map(media);
      const attendance = new Map<string, { name: string; subject: string; at: string }>();
      for (const event of events) {
        if (event.kind !== "verified") continue;
        const { subject, name } = event.payload as { subject: string; name: string };
        if (!attendance.has(subject)) attendance.set(subject, { subject, name, at: event.at });
      }
      const cell = (value: string) => `"${(/^[\s]*[=+@-]/u.test(value) ? "'" + value : value).replaceAll('"', '""')}"`;
      artifacts.set("attendance.csv", Buffer.from("\uFEFF主体,姓名,核验时间（UTC）\r\n" + [...attendance.values()]
        .map(({ subject, name, at }) => [subject, name, at].map(cell).join(",")).join("\r\n") + "\r\n"));
      artifacts.set("attendance.json", evidenceJson([...attendance.values()]));
      artifacts.set("timeline.json", evidenceJson(events.filter(({ kind }) => kind !== "ballot")));
      artifacts.set("votes.json", evidenceJson({ results: converted, ballots: events.filter(({ kind }) => kind === "ballot")}));
      const pendingNotices = await evidence.pendingArtifact(workspace, meetingId, "tally-notices.json");
      if (pendingNotices !== null) {
        artifacts.set("tally-notices.json", pendingNotices ?? evidenceJson({ tallyNotices: await this.evidenceTallyNotices(db, workspace, meeting) }));
      }
      artifacts.set("summary.pdf", await renderEvidenceSummary(meetingId, meeting.title, endedAt, events));
      return evidence.seal(workspace, meetingId, endedAt, { title: meeting.title, attendance: [...attendance.values()] }, artifacts, project);
    });
  }

  async queueEvidence(workspace: string, meetingId: string) {
    const { evidence, recording, evidenceJobs } = this;
    if (!evidence || !recording || !evidenceJobs) throw unavailable();
    const meeting = await this.requireMeeting(await this.getSession(workspace), meetingId);
    const endedAt = toIsoDateTimeString(meeting.ended_at);
    if (!meeting.room_id || !endedAt || meeting.status !== "closed") throw conflict();
    if (await evidence.hasRoot(workspace, meetingId)) {
      await evidence.status(workspace, meetingId);
      return;
    }
    const end = (await evidence.events(workspace, meetingId)).find(({ kind }) => kind === "recording-ended");
    await evidenceJobs.enqueue({ kind: "roster", workspace, meeting: String(meeting.id), room: meeting.room_id,
      actor: (end?.payload as { actor?: string } | undefined)?.actor ?? "", at: endedAt });
    this.wakeEvidence();
  }

  private wakeEvidence() {
    void this.evidenceJobs?.resume().catch(() => console.error("[meeting-evidence] 无法读取封存队列"));
  }

  async finalizeEvidence(job: EvidenceJob) {
    if (job.kind === "correction") return this.finalizeCorrection(job);
    const receipt = await this.settlement?.lookup(job.workspace, job.meeting);
    if (!receipt?.closed_at) return this.finalizeEvidenceJob(job);
    if (receipt.completed_at) return;
    if (receipt.room !== job.room) throw conflict();
    const lease = await this.settlement!.claim(receipt);
    if (!lease) throw conflict();
    const refresh = setInterval(() => void this.settlement!.renew(receipt, lease).catch(() => undefined), 60_000);
    refresh.unref?.();
    try {
      await this.finalizeEvidenceJob({ ...job, actor: receipt.closed_by!, at: settlementDate(receipt) }, { receipt, lease });
      await this.evidence!.status(job.workspace, job.meeting);
      await this.settlement!.complete(receipt, lease, true);
      this.events.publish(job.workspace, job.meeting, "all");
    } catch (error) {
      await this.settlement!.fail(receipt, lease).catch(() => undefined);
      await this.settlementFailure(receipt, "close");
      throw error;
    } finally { clearInterval(refresh); }
  }

  private async finalizeEvidenceJob(job: EvidenceJob, settlement?: { receipt: SettlementReceipt; lease: string }) {
    await this.sealMeetingEvidence(job, settlement);
    // 封存前已提交的更正在原包完成后补存。
    const db = await this.getSession(job.workspace);
    const meeting = await this.requireMeeting(db, job.meeting);
    if (meeting.corrected_at) await saveCorrectionEvidence(this.evidence!, job.workspace, job.meeting, await readCorrections(db, meeting.id));
  }

  private async sealMeetingEvidence({ workspace, meeting: meetingId, room, actor, at }: EvidenceJob,
    settlement?: { receipt: SettlementReceipt; lease: string }) {
    if (!settlement) await this.assertWorkspaceWritable(workspace);
    const project = settlement && ((projection: EvidenceProjectionInput) => this.settlement!.publishEvidence(settlement.receipt, settlement.lease, projection));
    const { evidence, recording } = this;
    if (!evidence || !recording) throw unavailable();
    if (!settlement && await evidence.hasRoot(workspace, meetingId)) {
      await evidence.publish(workspace, meetingId);
      return;
    }
    const endedAt = await this.withWorkspace(workspace, async () => {
      const db = await this.getSession(workspace);
      const meeting = await this.requireMeeting(db, meetingId);
      if (meeting.room_id !== room) throw conflict();
      if (settlement) await this.settlement!.closeMeeting(settlement.receipt, settlement.lease);
      else if (meeting.status !== "closed" || !meeting.ended_at) {
        await db.query("UPDATE $id SET status = 'closed', ended_at = ended_at ?? $at;",
          { id: meeting.id, at: new DateTime(new Date(at)) });
        this.events.publish(workspace, String(meeting.id), "all");
      }
      await this.media?.endRoster(workspace, room);
      const closed = await this.requireMeeting(db, meetingId);
      if (closed.status !== "closed" || !closed.ended_at) throw conflict();
      const mustArchive = settlement ? settlement.receipt.bindings?.attendance && settlement.receipt.bindings?.vote && !settlement.receipt.archived_at
        : !isFinallyArchived(closed) && closed.attendance_sheet && closed.vote_sheet;
      if (mustArchive) await this.writeArchive(db, workspace, closed,
        settlement && (body => this.settlement!.archive(settlement.receipt, settlement.lease, body)),
        settlement?.receipt.grace_cutoff ? dateTimeTimestamp(settlement.receipt.grace_cutoff) + 24 * 3600_000 : undefined);
      return toIsoDateTimeString(closed.ended_at)!;
    });
    if (this.media?.flushRosterEvents && !await this.media.flushRosterEvents(room, 10_000)) {
      throw new Error("会议事件尚未写入");
    }
    if (await evidence.hasRoot(workspace, meetingId)) { await evidence.publish(workspace, meetingId, project); return; }
    const readEvents = () => evidence.events(workspace, meetingId);
    const events = await readEvents();
    if (!events.some(({ kind }) => kind === "recording-ended")) {
      await this.appendEvidence(workspace, meetingId, `${room}:end`, "recording-ended",
        Date.parse(endedAt), { actor, room });
    }
    const starts = new Map(events.filter(({ kind }) => kind === "recording-started").map((event) => [event.id, event]));
    const segments: EvidenceEvent[] = [];
    // 从数据库确认的房间回溯，忽略未成功绑定到会议的启动尝试。
    for (let id: string | undefined = room; id;) {
      const start = starts.get(id);
      if (!start) throw new Error("会议缺少录制起始事件");
      segments.unshift(start);
      starts.delete(id);
      id = (start.payload as { previousRoom?: string | null } | null)?.previousRoom ?? undefined;
    }
    const files = new Map<string, EvidenceArtifact>();
    for (const [index, start] of segments.entries()) {
      const startedAt = Date.parse(start.at);
      const next = segments[index + 1];
      const expiresAt = (start.payload as { expiresAt?: number } | null)?.expiresAt ?? startedAt + SFU_ROOM_TTL_MS;
      const end = next ? Math.min(Date.parse(next.at), expiresAt) : Date.parse(endedAt);
      const readSegment = async () => (await readEvents()).filter(({ payload }) => {
        const eventRoom = (payload as { room?: string } | null)?.room;
        return eventRoom ? eventRoom === start.id : index === 0;
      });
      const segment = await recording.collect(start.id, meetingId, startedAt, end, readSegment, next ? `room-${start.id}-` : "");
      for (const [path, artifact] of segment.files) files.set(path, artifact);
      for (const event of segment.skipped) await evidence.append(workspace, meetingId, event);
    }
    await this.sealEvidence(workspace, meetingId, files, project);
  }

  moderation(actor: Actor, meetingId: string, command?: RosterMeetingCommand) {
    this.assertEnabled();
    return this.withWorkspace(actor.workspace, async () => {
      const db = await this.getSession(actor.workspace);
      return this.readModeration(actor, await this.requireMeeting(db, meetingId), command);
    });
  }

  private async readModeration(actor: Actor, meeting: Meeting, command?: RosterMeetingCommand) {
    if (!this.open(meeting) || !meeting.room_id || !this.media?.hasRosterRoom(actor.workspace, meeting.room_id)) throw noRoom();
    try {
      const controls = command ? await this.media.moderateRoster(actor, meeting.room_id, command)
        : this.media.rosterModeration(actor, meeting.room_id);
      return { ...controls, room_id: meeting.room_id };
    } finally {
      // 全员静音可能部分成功，失败后也要刷新主持状态。
      if (command) {
        const audience = command.action === "focus" || command.action === "lock" ? "all" : "admin";
        this.events.publish(actor.workspace, String(meeting.id), audience);
      }
    }
  }

  private async meetingPass(db: Query, meeting: Meeting, passId: string) {
    const pass = await this.pass(db, record(PASS_TABLE, passId));
    if (!pass || String(pass.meeting) !== String(meeting.id)) throw missing();
    return pass;
  }

  /** 桥接只读状态（路由层统一闸用）：发布切换期媒体控制写一律 503 可重试。 */
  get mediaReadonly(): boolean { return this.media?.isReadonly === true; }

  async revoke(database: string, meetingId: string, passId: string, actor: string) {
    this.assertEnabled();
    return this.withWorkspace(database, async () => {
      const db = await this.getSession(database);
      const meeting = await this.requireMeeting(db, meetingId);
      const pass = await this.meetingPass(db, meeting, passId);
      try {
        await db.query(`
          BEGIN TRANSACTION;
          LET $changed = UPDATE $id SET status = "revoked", lease_generation += 1 WHERE status = "active" RETURN id;
          IF array::len($changed) = 1 {
            CREATE roster_meeting_audit SET action = "revoked", target = $id, actor = $actor;
            CREATE roster_meeting_event SET meeting = $meeting, pass = $id, subject = $row, kind = "revoked", actor = $actor;
          };
          COMMIT TRANSACTION;
        `, { id: pass.id, actor, meeting: meeting.id, row: pass.roster_row });
      } catch (cause) { writeError(cause); }
      this.events.publish(database, String(meeting.id), { targetPassId: String(pass.id) });
      if (meeting.room_id) await this.media?.dropRoster(database, meeting.room_id, rosterSubject(pass.id));
    });
  }

  async waiting(database: string, meetingId: string) {
    this.assertEnabled();
    const db = await this.getSession(database);
    const meeting = await this.requireMeeting(db, meetingId);
    if (meeting.admission !== "waiting") throw conflict();
    return (await this.readWaiting(db, meeting)).map(({ expiresAt: _expiresAt, ...entry }) => entry);
  }

  private async readWaiting(db: Query, meeting: Meeting) {
    if (!this.open(meeting)) return [];
    const entries = statement<Pass>(await db.query(`
      SELECT id, roster_row, opened_at, lease_generation, lease_expires_at, expires_at
        FROM roster_meeting_pass WHERE meeting = $meeting AND status = "active"
          AND lease_state = "waiting" AND lease_expires_at > time::now() AND expires_at > time::now() ORDER BY opened_at;
    `, { meeting: meeting.id }));
    return Promise.all(entries.map(async (pass) => {
      const row = await this.row(db, pass, meeting);
      return { id: String(pass.id), generation: pass.lease_generation, name: fieldText(row?.name),
        identityHint: formatIdentityHint(row?.check_value, String(pass.id)),
        expiresAt: Math.min(dateTimeTimestamp(pass.lease_expires_at), dateTimeTimestamp(pass.expires_at)) };
    }));
  }

  async decide(database: string, meetingId: string, passId: string, generation: number, action: "admit" | "reject" | "kick", actor: string) {
    this.assertEnabled();
    return this.withWorkspace(database, async () => {
      const db = await this.getSession(database);
      const meeting = await this.requireMeeting(db, meetingId);
      const pass = await this.meetingPass(db, meeting, passId);
      const now = this.now();
      if (!this.open(meeting, now) || pass.status !== "active" || pass.lease_generation !== generation
        || !pass.lease_session || !pass.lease_state || pass.lease_state === "kicked"
        || (action !== "kick" && (meeting.admission !== "waiting" || pass.lease_state !== "waiting"
          || dateTimeTimestamp(pass.lease_expires_at) <= now))) throw conflict();
      const admitting = action === "admit";
      if (admitting && meeting.room_id && this.media?.isRosterLocked(database, meeting.room_id)) throw rosterRoomLocked();
      const deadline = Math.min(dateTimeTimestamp(pass.lease_verified_at) + SESSION_TTL, dateTimeTimestamp(pass.expires_at),
        dateTimeTimestamp(meeting.ends_at) || Infinity);
      try {
        await db.query(`
          BEGIN TRANSACTION;
          IF (SELECT VALUE status FROM $meeting)[0] != "open" { THROW "roster-pass-conflict"; };
          LET $changed = UPDATE $id SET lease_state = $state, lease_expires_at = $until, lease_generation = $next
            WHERE status = "active" AND lease_generation = $generation RETURN id;
          IF array::len($changed) != 1 { THROW "roster-pass-conflict"; };
          IF $audit != NONE { CREATE roster_meeting_audit SET action = $audit, target = $id, actor = $actor; };
          CREATE roster_meeting_event SET meeting = $meeting, pass = $id, subject = $row, kind = $kind, actor = $actor;
          COMMIT TRANSACTION;
        `, {
          id: pass.id, meeting: meeting.id, row: pass.roster_row, generation, next: admitting ? generation : generation + 1,
          state: admitting ? "admitted" : "kicked", until: new DateTime(new Date(admitting ? deadline : now)),
          audit: admitting ? undefined : "kicked", kind: admitting ? "admitted" : action === "reject" ? "rejected" : "kicked", actor,
        });
      } catch (cause) { writeError(cause); }
      this.events.publish(database, String(meeting.id), { targetPassId: String(pass.id) });
      await this.appendEvidence(database, String(meeting.id), recordDigest(String(pass.id), String(generation), action),
        admitting ? "admitted" : action === "reject" ? "rejected" : "kicked", now, { subject: String(pass.roster_row) });
      if (admitting) await this.rememberVoter(database, String(meeting.id), String(pass.id));
      else if (meeting.room_id) await this.media?.dropRoster(database, meeting.room_id, rosterSubject(pass.id));
    });
  }

  start(actor: Actor, meetingId: string) {
    this.assertEnabled();
    return this.withWorkspace(actor.workspace, async () => {
      const media = this.media;
      if (!media) throw unavailable();
      if (this.requireEvidence && (!this.evidence || !this.recording)) throw unavailable();
      const db = await this.getSession(actor.workspace);
      const meeting = await this.requireMeeting(db, meetingId);
      if (!this.open(meeting) || (meeting.room_id && media.hasRosterRoom(actor.workspace, meeting.room_id))) throw conflict();
      if (meeting.room_id && this.evidence && await this.evidenceJobs?.hasQueued({
        kind: "roster", workspace: actor.workspace, meeting: String(meeting.id),
      })) throw conflict();
      const bound = await this.boundSheets(db, meeting);
      if (!bound.some(({ id }) => String(id) === String(meeting.roster_sheet))) throw missing();
      const binding = (id?: RecordId) => {
        const row = id && bound.find(sheet => String(sheet.id) === String(id));
        return row ? { id: String(row.id), table: row.table_name } : undefined;
      };
      const settlementBindings: SettlementBindings = { roster: binding(meeting.roster_sheet)!, attendance: binding(meeting.attendance_sheet),
        vote: binding(meeting.vote_sheet), ballot: binding(meeting.ballot_sheet) };
      const snapshot = meeting.roster_snapshot ?? await this.snapshotRoster(db, meeting);
      if (this.evidence) {
        if (!this.recording) throw unavailable();
        await this.recording.ready();
      }
      const startProof = await this.settlement?.reserveStart(actor.workspace, String(meeting.id));
      let room: MeetingSfuRoom | undefined;
      try {
        if (meeting.room_id) await media.endRoster(actor.workspace, meeting.room_id);
        room = await media.startRoster(actor, Math.min(media.maxSeats, snapshot.length + 2),
          dateTimeTimestamp(meeting.ends_at) || undefined, this.evidence && {
            ready: () => this.recording!.ready(),
            append: async (id, kind, at, payload) => {
              await this.appendEvidence(actor.workspace, String(meeting.id), id, kind, at, { ...payload, room: room!.id });
            },
          }, (audience) => this.events.publish(actor.workspace, String(meeting.id), audience), String(meeting.id));
        if (startProof) await this.settlement!.registerRoom(actor.workspace, String(meeting.id), startProof, room.id);
        await this.appendEvidence(actor.workspace, String(meeting.id), room.id, "recording-started", this.now(),
          { actor: actor.subject, room: room.id, previousRoom: meeting.room_id ?? null, expiresAt: room.expiresAt });
        const rows = statement(await db.query(
          "UPDATE $id SET room_id = $room, roster_snapshot = $snapshot WHERE status = 'open' AND room_id = $previous RETURN id;",
          { id: meeting.id, room: room.id, previous: meeting.room_id, snapshot },
        ));
        if (rows.length !== 1) throw conflict();
        if (startProof) {
          try { await this.settlement!.confirmStart(actor.workspace, String(meeting.id), startProof, room.id, settlementBindings); }
          catch (error) {
            // An uncertain write is never repeated blindly. Only the exact
            // committed start receipt can turn a lost reply into success.
            const confirmed = await this.settlement!.lookup(actor.workspace, String(meeting.id)).catch(() => undefined);
            if (!confirmed?.started_at || confirmed.room !== room.id || confirmed.start_token) throw error;
          }
        }
      } catch (cause) {
        let cleaned = false;
        if (room) {
          try { await media.endRoster(actor.workspace, room.id); cleaned = true; } catch { /* durable pending start retained */ }
        }
        if (startProof) {
          await this.settlement!.failedStart(actor.workspace, String(meeting.id), startProof, cleaned).catch(() => undefined);
          const receipt = await this.settlement!.lookup(actor.workspace, String(meeting.id)).catch(() => undefined);
          if (receipt) await this.settlementFailure(receipt, "start");
          if (!(cause instanceof HttpError)) throw new HttpError(503, "meeting-settlement-unavailable", "会议开始凭证暂未确认，请稍后重试");
        }
        writeError(cause);
      }
      this.events.publish(actor.workspace, String(meeting.id), "all");
      return room;
    });
  }

  /**
   * 系统数据库就绪后由启动流程调用：恢复进行中的会议并续跑封存队列。stop 立即放弃等待中的重试与读取，
   * 只等已经发出的散房动作落地，供关停流程在关闭数据库之前收尾。
   */
  startRecovery(): { settled: Promise<void>; stop(): Promise<void> } {
    const abort = new AbortController();
    const settled = this.recoverMedia(abort.signal).catch((error: unknown) => {
      console.error("[meeting-roster] 媒体接线恢复异常", { errorName: error instanceof Error ? error.name : typeof error });
    });
    // 桥接只读副本不领取封存任务：散房会被拒绝，只会抢占正式进程的收尾租约并误发告警。
    if (!this.mediaReadonly) this.evidenceJobs?.start();
    return { settled, stop: () => { abort.abort(); return settled; } };
  }

  /**
   * 发布重启后的媒体接线恢复：SFU 收养的存活管理房按会议重接存证与变更通知，
   * 会议已关闭或房主不匹配则散房。重接线窗口内媒体准入由 SFU 侧 503 挡回，客户端退避重试。
   *
   * 失败按 250ms 起、2s 封顶退避，每轮结束才排下一轮，不会重叠堆积。至多重试 30 分钟——
   * 覆盖发布窗口内的库抖动；超时后房间保持 503（安全终态，授权存疑时永不错误放行），
   * 由下一次进程重启或会议自然到期收尾。
   */
  async recoverMedia(signal?: AbortSignal): Promise<void> {
    const media = this.media;
    if (!media?.adoptedManagedRooms || !media.attachRoster) return;
    const deadline = this.now() + RECOVERY_LIMIT_MS;
    let pending: Map<string, AdoptedRoom> | undefined;
    let delay = RECOVERY_RETRY_MS;
    let loggedAt = -Infinity;
    while (!signal?.aborted && this.now() < deadline) {
      const errors: unknown[] = [];
      try {
        // 上游收养未完成时没有房间清单，不能当作「无需恢复」提前结束。
        if (!pending) {
          await media.whenReady?.();
          pending = new Map(media.adoptedManagedRooms().map((room) => [`${room.workspace}/${room.roomId}`, room]));
        }
        const before = pending.size;
        await Promise.all([...pending].map(async ([key, room]) => {
          try { if (await this.recoverRoom(room, signal)) pending!.delete(key); }
          catch (error) { errors.push(error); }
        }));
        if (!pending.size) return;
        if (pending.size < before) delay = RECOVERY_RETRY_MS;
      } catch (error) { errors.push(error); }
      if (signal?.aborted) return;
      if (errors.length && this.now() - loggedAt >= RECOVERY_LOG_MS) {
        loggedAt = this.now();
        console.error("[meeting-roster] 媒体接线恢复失败，将重试", {
          pending: pending?.size ?? null, errorNames: [...new Set(errors.map((error) => error instanceof Error ? error.name : typeof error))],
        });
      }
      await pause(delay, signal);
      delay = Math.min(delay * 2, RECOVERY_MAX_RETRY_MS);
    }
    if (!signal?.aborted) {
      console.error("[meeting-roster] 媒体接线恢复超时，房间保持准入 503", { rooms: pending ? [...pending.keys()] : null });
    }
  }

  /** 恢复一个收养房。返回 true 表示已有定论；false 或抛错都保持 503 等下一轮。 */
  private async recoverRoom({ workspace, roomId, meetingId }: AdoptedRoom, signal?: AbortSignal): Promise<boolean> {
    const media = this.media!;
    // 查询失败 ≠ 会议不存在：失败时既不放行也不散房。只有确实查到会议不存在、已关闭或房间易主才散房。
    const { receipt, meeting } = await withDeadline(RECOVERY_READ_TIMEOUT_MS, unavailable(), () => abortable(signal, async () => {
      // 先读收尾凭证再读会议：开始流程先写会议房间号、后清凭证，反过来读会把刚开好的会当成易主。
      const receipt = await this.settlement?.lookup(workspace, meetingId);
      const meeting = await this.requireMeeting(await this.getSession(workspace), meetingId).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 404) return undefined;
        throw error;
      });
      return { receipt, meeting };
    }));
    const ended = !meeting || !this.open(meeting) || Boolean(receipt?.closed_at);
    const abandonedStart = receipt?.start_token && roomId !== receipt.room ? receipt.start_token : undefined;
    if (ended || abandonedStart || String(meeting.room_id) !== roomId) {
      if (abandonedStart && this.now() - dateTimeTimestamp(receipt!.start_reserved_at) < RECOVERY_START_GRACE_MS) return false;
      // 桥接只读副本不散房、不写收尾：结束的会议保持 503，由正式进程处理；其余等正式进程写定后再看。
      if (this.mediaReadonly) return ended;
      await media.endRoster(workspace, roomId);
      if (abandonedStart) {
        await this.settlement!.failedStart(workspace, meetingId, abandonedStart, true);
        await this.settlementFailure(receipt!, "start");
      }
      return true;
    }
    const recording = this.evidence && {
      ready: () => this.recording!.ready(),
      append: async (id: string, kind: string, at: number, payload: Parameters<RoomRecording["append"]>[3]) => {
        await this.appendEvidence(workspace, meetingId, id, kind, at, { ...payload, room: roomId });
      },
    };
    media.attachRoster!(workspace, roomId, recording || undefined, (audience) => this.events.publish(workspace, meetingId, audience));
    return true;
  }

  async end(actor: Actor, meetingId: string) {
    this.assertEnabled();
    const database = actor.workspace;
    if (this.settlement) {
      return this.withWorkspace(database, async () => {
        const db = await this.getSession(database);
        const meeting = await this.requireMeeting(db, meetingId);
        if (meeting.room_id && this.media?.hasRosterRoom(database, meeting.room_id)) this.media.assertRosterHost(actor, meeting.room_id);
        if (meeting.room_id && this.evidence) {
          if (!this.evidenceJobs) throw unavailable();
          const known = await this.settlement!.lookup(database, meetingId);
          if (!known?.closed_at && meeting.status === "closed" && (!meeting.attendance_sheet || !meeting.vote_sheet || meeting.archived_at)) {
            // Historical completed meetings have no new control-plane receipt.
            // Verify the existing seal rather than enqueue a second closure.
            try { await this.evidence.status(database, meetingId); return "closed" as const; }
            catch { /* not a verified completed result; continue the normal authorization path */ }
          }
          const prior = !known?.closed_at ? await this.evidenceJobs.queued({ kind: "roster", workspace: database, meeting: meetingId }) : undefined;
          if (prior && prior.room !== meeting.room_id) throw conflict();
          const priorAt = prior && Number.isFinite(Date.parse(prior.at)) ? new DateTime(new Date(prior.at)) : undefined;
          const receipt = await this.settlement!.requestClose(database, meetingId, meeting.room_id, prior?.actor ?? actor.subject, false, priorAt);
          if (receipt.completed_at) {
            await this.evidence.status(database, meetingId);
            if (meeting.status !== "closed" || (meeting.attendance_sheet && meeting.vote_sheet && !meeting.archived_at)) throw conflict();
            return "closed" as const;
          }
          await this.evidenceJobs.enqueue({ kind: "roster", workspace: database, meeting: meetingId,
            room: meeting.room_id, actor: receipt.closed_by!, at: settlementDate(receipt) });
          this.events.publish(database, meetingId, "all");
          this.wakeEvidence();
          return "processing" as const;
        }
        await this.assertWorkspaceWritable(database);
        const changed = statement(await db.query("UPDATE $id SET status = 'closed', ended_at = ended_at ?? $at RETURN id;",
          { id: meeting.id, at: new DateTime(new Date(this.now())) }));
        if (changed.length !== 1 || (await this.requireMeeting(db, meetingId)).status !== "closed") throw conflict();
        return "closed" as const;
      });
    }
    try {
      await this.withWorkspace(database, async () => {
        const db = await this.getSession(database);
        const meeting = await this.requireMeeting(db, meetingId);
        if (meeting.room_id && this.media?.hasRosterRoom(database, meeting.room_id)) this.media.assertRosterHost(actor, meeting.room_id);
        const at = dateTimeTimestamp(meeting.ended_at) || this.now();
        if (this.evidence && meeting.room_id && meeting.status !== "closed") {
          if (!this.evidenceJobs) throw unavailable();
          await this.evidenceJobs.enqueue({ kind: "roster", workspace: database, meeting: String(meeting.id),
            room: meeting.room_id, actor: actor.subject, at: new Date(at).toISOString() });
        }
        const changed = statement(await db.query("UPDATE $id SET status = 'closed', ended_at = ended_at ?? $at RETURN id;", {
          id: meeting.id, at: new DateTime(new Date(at)),
        }));
        if (changed.length !== 1 || (await this.requireMeeting(db, meetingId)).status !== "closed") throw conflict();
        this.events.publish(database, String(meeting.id), "all");
        if (meeting.room_id) await this.media?.endRoster(database, meeting.room_id);
        if (this.evidence && meeting.room_id && meeting.status !== "closed") {
          const closed = await this.requireMeeting(db, meetingId);
          await this.appendEvidence(database, String(meeting.id), `${meeting.room_id}:end`, "recording-ended",
            dateTimeTimestamp(closed.ended_at), { actor: actor.subject, room: meeting.room_id });
        }
        if (meeting.attendance_sheet && meeting.vote_sheet) {
          try {
            await this.writeArchive(db, database, await this.requireMeeting(db, meetingId));
          } catch (cause) {
            // 闭会动作本身已提交，归档异常不得阻塞结束会议，前端将展示明确重试提示。
            console.warn("[meeting-roster] auto archive on end failed", {
              meetingId: String(meeting.id),
              code: cause instanceof HttpError ? cause.code : "unknown",
            });
          }
        }
      });
    } finally { this.wakeEvidence(); }
  }
}
