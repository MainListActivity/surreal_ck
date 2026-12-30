import { displayTimeZone } from "@surreal-ck/shared/date-format";
/**
 * 会议纪要生成：主持人请求后，服务端用其调用者会话读取 meeting_note 与逐条发言、案件背景，
 * 调 Gemini 生成结构化纪要并写回 meeting_note。生成可能超过边缘代理的响应时限，
 * 因此接口立即返回 202，后台完成后更新 minutes_status，页面直连数据库读取结果。
 */
import { Hono, type MiddlewareHandler } from "hono";
import { RecordId, type Surreal } from "surrealdb";
import { createCallerSession } from "../ai/caller-session";
import { env, type ServerEnv } from "../env";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { isSfuRoomId } from "../meeting/sfu";
import { calendarMinutes, generateMinutes, MAX_NAMES, MinutesError, type MeetingMinutes, type MinutesCase, type MinutesInput } from "../meeting/minutes";
import { parseServiceAccount, serviceAccountToken } from "../meeting/transcribe-providers";
import { requireOidc } from "../middleware/oidc";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { closeSurrealBounded } from "../db/surreal-close";

export type NotesSession = Pick<Surreal, "query" | "close">;
export type MinutesGenerator = { model: string; generate: (input: MinutesInput) => Promise<MeetingMinutes> };

type Options = {
  assertWorkspaceWritable?: (database: string) => Promise<void>;
  workspaceScope: Pick<WorkspaceScopeModule, "resolveCollaborationScope">;
  requireUser?: () => MiddlewareHandler<AppBindings>;
  openCallerSession?: (token: string) => Promise<NotesSession>;
  generator?: MinutesGenerator | null;
  /** 测试用：拿到后台任务以便等待。 */
  onJob?: (job: Promise<void>) => void;
};

type DateLike = Date | { toDate(): Date } | string;
type NoteRow = {
  creation_zone?: string; deadline_zone?: string;
  host: RecordId; title: string; kind: "private" | "roster"; context?: string;
  started_at: DateLike; ended_at?: DateLike; participants?: { id: string; name: string; role: string }[];
};
type UtteranceRow = { speaker_id: string; speaker_name: string; text: string; at: DateLike };
type CaseRow = {
  paper_zone?: string; case_name?: string; case_number?: string; court_name?: string; debtor_name?: string; administrator_name?: string;
  procedure_type?: string; acceptance_date?: string; filing_deadline?: string; bankruptcy_declared_at?: string;
};

const path = "/api/meeting/notes";
const denied = () => new HttpError(403, "meeting-notes-denied", "只有本场会议的主持人可以生成会议纪要");

function toDate(value: DateLike): Date {
  if (value instanceof Date) return value;
  if (typeof value === "object" && typeof value.toDate === "function") return value.toDate();
  return new Date(String(value));
}

type MinutesEnv = Pick<ServerEnv, "MEETING_GOOGLE_SA_JSON" | "MEETING_GOOGLE_LOCATION" | "MEETING_MINUTES_MODEL">;

/** 有 Google 服务账号才提供纪要生成。 */
export function minutesGeneratorFromEnv(source: MinutesEnv = env): MinutesGenerator | null {
  const account = parseServiceAccount(source.MEETING_GOOGLE_SA_JSON);
  if (!account) return null;
  const config = {
    project: account.project_id, location: source.MEETING_GOOGLE_LOCATION, model: source.MEETING_MINUTES_MODEL,
    token: serviceAccountToken(account),
  };
  return { model: config.model, generate: (input) => generateMinutes(input, config) };
}

async function readCase(session: NotesSession): Promise<MinutesCase | undefined> {
  const [row] = await session.query<[CaseRow | undefined]>("SELECT * FROM ONLY bankruptcy_case:current").collect();
  if (!row) return undefined;
  if (row.paper_zone && !displayTimeZone(row.paper_zone)) throw new HttpError(409, "meeting-calendar-invalid", "请核对案件时区");
  return {
    timeZone: displayTimeZone(row.paper_zone), caseName: row.case_name ?? "", caseNumber: row.case_number, courtName: row.court_name, debtorName: row.debtor_name,
    administratorName: row.administrator_name, procedureType: row.procedure_type, acceptanceDate: row.acceptance_date,
    filingDeadline: row.filing_deadline, bankruptcyDeclaredAt: row.bankruptcy_declared_at,
  };
}

/** 债权人名称与联系人，作为纪要纠正同音错字的名单；没有名册表时为空。 */
async function readNames(session: NotesSession): Promise<string[]> {
  try {
    const [rows] = await session.query<[{ name?: string; contact_name?: string }[]]>(
      "SELECT name, contact_name FROM creditor_roster LIMIT $limit", { limit: MAX_NAMES },
    ).collect();
    return rows.flatMap((row) => [row.name, row.contact_name].filter((value): value is string => typeof value === "string" && !!value.trim()));
  } catch {
    return [];
  }
}

export function createMeetingNotesRoutes(options: Options) {
  const routes = new Hono<AppBindings>();
  const user = (options.requireUser ?? requireOidc)();
  const openSession = options.openCallerSession ?? ((token) => createCallerSession(token, { logQueries: false }));
  const generator = options.generator === undefined ? minutesGeneratorFromEnv() : options.generator;
  const running = new Set<string>();

  routes.use(`${path}/*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  routes.post(`${path}/:room/minutes`, user, async (c) => {
    if (!generator) throw new HttpError(503, "meeting-minutes-unavailable", "当前部署未配置会议纪要模型");
    const room = c.req.param("room");
    if (!isSfuRoomId(room)) throw denied();
    const { db, ac } = c.var.user.raw;
    if (typeof db !== "string" || (ac !== "admin" && ac !== "participant")) throw denied();
    const scope = await options.workspaceScope.resolveCollaborationScope({ subject: c.var.user.subject, dbName: db });
    if (scope.kind !== "participant" || scope.scope.db !== db) throw denied();
    await options.assertWorkspaceWritable?.(db);
    const key = `${db}/${room}`;
    if (running.has(key)) return c.json({ status: "generating" }, 202);

    const session = await openSession(c.var.user.rawToken).catch(() => { throw denied(); });
    const note = new RecordId("meeting_note", room);
    let input: MinutesInput;
    try {
      const [me, row] = await session.query<[RecordId | undefined, NoteRow | undefined]>(
        "RETURN fn::current_user(); SELECT * FROM ONLY $note;", { note },
      ).collect();
      if (!row) throw new HttpError(404, "meeting-note-not-found", "没有找到本场会议的文字记录");
      if (!me || String(row.host) !== String(me)) throw denied();
      const [utterances] = await session.query<[UtteranceRow[]]>(
        "SELECT seq, speaker_id, speaker_name, text, at FROM meeting_utterance WHERE note = $note ORDER BY at, seq", { note },
      ).collect();
      if (!utterances.length) throw new HttpError(409, "meeting-note-empty", "本场会议还没有转写文字，无法生成纪要");
      const caseInfo = await readCase(session);
      let zone = displayTimeZone(row.deadline_zone) ?? caseInfo?.timeZone;
      if (!zone && row.kind === "roster") {
        const [creation] = await session.query<[string | undefined]>(
          "SELECT VALUE creation_zone FROM ONLY roster_meeting WHERE room_id = $room LIMIT 1;", { room },
        ).collect();
        zone = displayTimeZone(creation);
      }
      zone ??= displayTimeZone(row.creation_zone) ?? displayTimeZone(c.req.header("X-Display-Time-Zone")) ?? "Asia/Shanghai";
      const names = await readNames(session);
      const [[saved]] = await session.query<[{ deadline_zone: string }[]]>(
        "UPDATE $note SET deadline_zone = $zone, minutes_status = 'generating', minutes_error = NONE RETURN deadline_zone",
        { note, zone },
      ).collect();
      const timeZone = displayTimeZone(saved?.deadline_zone);
      if (!timeZone) throw denied();
      input = {
        timeZone,
        uiLocale: c.req.header("accept-language") === "en" ? "en" : "zh",
        title: row.title, kind: row.kind, context: row.context, startedAt: toDate(row.started_at),
        endedAt: row.ended_at ? toDate(row.ended_at) : undefined, participants: row.participants ?? [],
        utterances: utterances.map((item) => ({ speakerId: item.speaker_id, speakerName: item.speaker_name, text: item.text, at: toDate(item.at) })),
        caseInfo, names,
      };
    } catch (error) {
      await closeSurrealBounded(session);
      throw error;
    }

    running.add(key);
    const job = (async () => {
      try {
        const minutes = await generator.generate(input);
        await options.assertWorkspaceWritable?.(db);
        await session.query(
          "UPDATE $note SET minutes = $minutes, minutes_status = 'ready', minutes_model = $model, minutes_at = time::now(), minutes_error = NONE",
          { note, minutes: calendarMinutes(minutes, input), model: generator.model },
        ).collect();
      } catch (error) {
        const message = error instanceof MinutesError ? error.code : "failed";
        if (!(error instanceof MinutesError)) console.error("[meeting-minutes] generate failed", error instanceof Error ? error.message : error);
        await Promise.resolve(options.assertWorkspaceWritable?.(db)).then(() =>
          session.query("UPDATE $note SET minutes_status = 'failed', minutes_error = $message", { note, message }).collect()
        ).catch(() => undefined);
      } finally {
        running.delete(key);
        await closeSurrealBounded(session);
      }
    })();
    options.onJob?.(job);
    return c.json({ status: "generating" }, 202);
  });

  return routes;
}
