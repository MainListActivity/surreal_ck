import { getWebRuntimeConfig } from "../../runtime-config";
import { localeTag, type Locale } from "../i18n/locale";
import { minutesFieldCode } from "../i18n/meeting";
import { meetingZh, type MeetingMessages } from "../i18n/meeting.zh";
/**
 * 会议文字记录与 AI 纪要的数据层（082 meeting_note / meeting_utterance）。
 * 主持人浏览器在开启实时转写后建档并逐条追加定稿发言；纪要由服务端生成后写回，页面直连数据库读取。
 */
import { RecordId, type DateTime } from "surrealdb";
import { refresh } from "../auth";
import type { SurrealConn } from "../surreal";

export type MeetingNoteKind = "private" | "roster";
export type MinutesStatus = "none" | "generating" | "ready" | "failed";
export type MeetingNoteParticipant = { id: string; name: string; role: string };
export type MeetingMinutes = {
  deadlineTimeZone?: string;
  summary: string;
  topics: { title: string; points: string[]; refs: number[] }[];
  decisions: { content: string; status: string; decidedBy?: string | null; refs: number[] }[];
  actionItems: { task: string; owner: string | null; due: string | null; dueSaid?: string | null; refs: number[] }[];
  openQuestions: { content: string; refs: number[] }[];
  /** 参会各方的请求、主张、异议及是否得到回应；早期纪要没有此项。 */
  requests?: { party: string; content: string; status: string; response: string | null; refs: number[] }[];
  /** 需人工核对的名称、金额、日期、发言人；早期纪要没有此项。 */
  checks?: { kind: string; content: string; refs: number[] }[];
  caveats: string[];
};

/** 新展示和下载跟随浏览器时区，纪要内已有的日期原文保持不变。 */
export const MEETING_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
export type MeetingNoteSummary = {
  room: string;
  title: string;
  kind: MeetingNoteKind;
  startedAt: Date;
  endedAt?: Date;
  minutesStatus: MinutesStatus;
  mine: boolean;
};
export type MeetingNoteDetail = MeetingNoteSummary & {
  context?: string;
  participants: MeetingNoteParticipant[];
  minutes?: MeetingMinutes;
  minutesError?: string;
  minutesModel?: string;
  minutesAt?: Date;
};
export type MeetingUtterance = { seq: number; speakerId: string; speakerName: string; text: string; at: Date };
/** 待持久化的定稿发言（来自服务端转写缓冲）。 */
export type UtteranceInput = { seq: number; speakerId?: string; speaker: string; text: string; at: number };

type DateValue = Date | DateTime | string;
type NoteRow = {
  id: RecordId; title: string; kind: MeetingNoteKind; started_at: DateValue; ended_at?: DateValue; minutes_status: MinutesStatus;
  mine: boolean; context?: string; participants?: MeetingNoteParticipant[]; minutes?: MeetingMinutes; minutes_error?: string;
  minutes_model?: string; minutes_at?: DateValue;
};
type UtteranceRow = { seq: number; speaker_id: string; speaker_name: string; text: string; at: DateValue };

export const noteId = (room: string) => new RecordId("meeting_note", room);

function toDate(value: DateValue): Date {
  if (value instanceof Date) return value;
  if (typeof value === "object" && "toDate" in value) return value.toDate();
  return new Date(String(value));
}

function roomOf(id: RecordId): string {
  return String(id.id);
}

export function defaultNoteTitle(kind: MeetingNoteKind, at: Date, copy = meetingZh.notesExport, language: Locale = "zh"): string {
  const time = at.toLocaleString(localeTag(language), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: MEETING_TIME_ZONE });
  return `${kind === "roster" ? copy.rosterTitle : copy.privateTitle} ${time}`;
}

/** 建档（已存在则保留原标题与开始时间），并清除结束时间以便续记；返回记录里已有的参会人。 */
export async function openMeetingNote(conn: SurrealConn, input: {
  room: string; kind: MeetingNoteKind; title: string; startedAt: Date; participants: MeetingNoteParticipant[];
}): Promise<MeetingNoteParticipant[]> {
  const id = noteId(input.room);
  await conn.query(
    "INSERT IGNORE INTO meeting_note { id: $id, kind: $kind, host: fn::current_user(), title: $title, started_at: $at, creation_zone: $zone, participants: $participants }",
    { id, kind: input.kind, title: input.title.slice(0, 200), at: input.startedAt, zone: MEETING_TIME_ZONE, participants: input.participants },
  );
  const [row] = await conn.query<{ participants?: MeetingNoteParticipant[] }>("UPDATE $id SET ended_at = NONE RETURN participants", { id });
  return row?.participants ?? [];
}

export async function updateMeetingNote(conn: SurrealConn, room: string, patch: {
  title?: string; context?: string | null; participants?: MeetingNoteParticipant[]; endedAt?: Date;
}): Promise<void> {
  const merge: Record<string, unknown> = {};
  if (patch.title !== undefined) merge.title = patch.title.trim().slice(0, 200);
  if (patch.context !== undefined) merge.context = patch.context?.trim() ? patch.context.trim().slice(0, 4000) : undefined;
  if (patch.participants) merge.participants = patch.participants;
  if (patch.endedAt) merge.ended_at = patch.endedAt;
  if (!Object.keys(merge).length) return;
  await conn.query("UPDATE $id MERGE $merge", { id: noteId(room), merge });
}

/** 追加定稿发言；记录 id 含房间号、时间与序号，重复提交不会重复保存。 */
export async function saveUtterances(conn: SurrealConn, room: string, segments: readonly UtteranceInput[]): Promise<void> {
  const note = noteId(room);
  const rows = segments.filter((segment) => segment.text.trim()).map((segment) => ({
    id: new RecordId("meeting_utterance", [room, segment.at, segment.seq]),
    note,
    seq: segment.seq,
    speaker_id: (segment.speakerId || segment.speaker).slice(0, 200),
    speaker_name: segment.speaker.trim().slice(0, 200) || meetingZh.notesExport.unknownSpeaker,
    text: segment.text.trim().slice(0, 4000),
    at: new Date(segment.at),
  }));
  if (rows.length) await conn.query("INSERT IGNORE INTO meeting_utterance $rows", { rows });
}

function summary(row: NoteRow): MeetingNoteSummary {
  return {
    room: roomOf(row.id), title: row.title, kind: row.kind, startedAt: toDate(row.started_at),
    endedAt: row.ended_at ? toDate(row.ended_at) : undefined, minutesStatus: row.minutes_status, mine: row.mine === true,
  };
}

export async function listMeetingNotes(conn: SurrealConn, limit = 50): Promise<MeetingNoteSummary[]> {
  const rows = await conn.query<NoteRow>(
    `SELECT id, title, kind, started_at, ended_at, minutes_status, host = fn::current_user() AS mine
       FROM meeting_note ORDER BY started_at DESC LIMIT $limit`,
    { limit },
  );
  return rows.map(summary);
}

export async function loadMeetingNote(conn: SurrealConn, room: string): Promise<{ note: MeetingNoteDetail; utterances: MeetingUtterance[] } | null> {
  const id = noteId(room);
  const [row] = await conn.query<NoteRow>(
    `SELECT id, title, kind, started_at, ended_at, minutes_status, host = fn::current_user() AS mine, context, participants,
            minutes, minutes_error, minutes_model, minutes_at FROM $id`,
    { id },
  );
  if (!row) return null;
  const rows = await conn.query<UtteranceRow>(
    "SELECT seq, speaker_id, speaker_name, text, at FROM meeting_utterance WHERE note = $id ORDER BY at, seq",
    { id },
  );
  return {
    note: {
      ...summary(row), context: row.context, participants: row.participants ?? [], minutes: row.minutes,
      minutesError: row.minutes_error, minutesModel: row.minutes_model, minutesAt: row.minutes_at ? toDate(row.minutes_at) : undefined,
    },
    utterances: rows.map((item) => ({
      seq: item.seq, speakerId: item.speaker_id, speakerName: item.speaker_name, text: item.text, at: toDate(item.at),
    })),
  };
}

export class MinutesRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

/** 请服务端生成（或重新生成）纪要；结果异步写回 meeting_note.minutes。 */
export async function requestMinutes(room: string, language: Locale = "zh"): Promise<void> {
  const token = await refresh();
  if (!token) throw new MinutesRequestError(401, meetingZh.feedback.minutesRequest["oidc-expired"], "oidc-expired");
  const response = await fetch(`${getWebRuntimeConfig()?.apiBaseUrl ?? ""}/api/meeting/notes/${encodeURIComponent(room)}/minutes`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Accept-Language": language, "X-Display-Time-Zone": MEETING_TIME_ZONE },
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
    throw new MinutesRequestError(response.status, data?.error?.message ?? meetingZh.feedback.minutesError, data?.error?.code);
  }
}

/** 待办期限保留发言的期限原话；日期格式由界面语言决定。 */
export function dueLabel(
  item: { due: string | null; dueSaid?: string | null },
  language: Locale = "zh",
  copy: MeetingMessages = meetingZh,
): string {
  const iso = item.due?.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
  const isoDate = iso ? new Date(`${iso[0]}T00:00:00Z`) : undefined;
  const date = isoDate && !Number.isNaN(isoDate.getTime())
    ? new Intl.DateTimeFormat(localeTag(language), { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }).format(isoDate)
    : item.due?.trim();
  const said = item.dueSaid?.trim();
  if (date && said && said !== item.due) {
    const explicit = iso && Array.from(said.matchAll(/(?:^|\D)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/gu))
      .some(([, month, day]) => Number(month) === Number(iso[2]) && Number(day) === Number(iso[3]));
    const kind = explicit ? "explicit" : /工作日|\b(?:business|working) days?\b/iu.test(said) ? "workdays" : "estimated";
    return copy.notesExport.dueContext(date, said, kind);
  }
  return date || said || copy.meetingNotes.unspecified;
}

export function meetingNoteMarkdown(
  note: MeetingNoteDetail,
  utterances: readonly MeetingUtterance[],
  language: Locale = "zh",
  copy: MeetingMessages = meetingZh,
): string {
  const { notesExport: labels, meetingNotes: view, feedback } = copy;
  const timeOptions = { hour12: false, timeZone: MEETING_TIME_ZONE };
  const refs = (list: number[]) => list.length ? labels.refs(list.map(value => `#${value}`).join(labels.listSeparator)) : "";
  const lines = [`# ${note.title}`, "", `- ${labels.time(note.startedAt.toLocaleString(localeTag(language), timeOptions))}`];
  if (note.participants.length) lines.push(`- ${labels.people(note.participants.map(person => person.name).join(labels.listSeparator))}`);
  lines.push("", `> ${labels.minutesDisclaimer}`, "");
  const minutes = note.minutes;
  if (minutes) {
    lines.push(`## ${view.overview}`, "", minutes.summary, "");
    if (minutes.checks?.length) {
      lines.push(`## ${view.manualChecks}`, "", ...minutes.checks.map(item => {
        const kind = minutesFieldCode(item.kind, meetingZh.feedback.minutesChecks) ?? "other";
        return `- 【${feedback.minutesChecks[kind]}】${item.content}${refs(item.refs)}`;
      }), "");
    }
    if (minutes.topics.length) {
      lines.push(`## ${view.topics}`, "");
      for (const topic of minutes.topics) {
        lines.push(`### ${topic.title}${refs(topic.refs)}`, "", ...topic.points.map(point => `- ${point}`), "");
      }
    }
    if (minutes.decisions.length) {
      lines.push(`## ${view.decisions}`, "", ...minutes.decisions.map(item => {
        const status = minutesFieldCode(item.status, meetingZh.feedback.minutesDecision) ?? "pending";
        return `- 【${feedback.minutesDecision[status]}】${item.content}${item.decidedBy ? ` (${item.decidedBy})` : ""}${refs(item.refs)}`;
      }), "");
    }
    if (minutes.requests?.length) {
      lines.push(`## ${view.requests}`, "");
      for (const item of minutes.requests) {
        const status = minutesFieldCode(item.status, meetingZh.feedback.minutesResponse) ?? "unanswered";
        lines.push(`- ${labels.statement(`**${item.party}**`, item.content)}${refs(item.refs)}`,
          item.response ? `  - ${labels.statement(feedback.minutesResponse[status], item.response)}` : `  - ${feedback.minutesResponse[status]}`);
      }
      lines.push("");
    }
    if (minutes.actionItems.length) {
      lines.push(`## ${view.actionItems}`, "",
        ...(minutes.deadlineTimeZone ? [view.deadlineZone(minutes.deadlineTimeZone), ""] : []), `| ${view.task} | ${view.owner} | ${view.due} | ${view.source} |`, "| --- | --- | --- | --- |");
      for (const item of minutes.actionItems) {
        const cell = (value: string) => value.replace(/\|/gu, "\\|").replace(/\n/gu, " ");
        lines.push(`| ${cell(item.task)} | ${cell(item.owner ?? view.unspecified)} | ${cell(dueLabel(item, language, copy))} | ${item.refs.map(value => `#${value}`).join(" ")} |`);
      }
      lines.push("");
    }
    if (minutes.openQuestions.length) {
      lines.push(`## ${view.openQuestions}`, "", ...minutes.openQuestions.map(item => `- ${item.content}${refs(item.refs)}`), "");
    }
    if (minutes.caveats.length) lines.push(`## ${minutes.checks?.length ? view.otherNotes : view.manualChecks}`, "", ...minutes.caveats.map(item => `- ${item}`), "");
  }
  lines.push(`## ${view.statementCount(utterances.length)}`, "");
  utterances.forEach((item, index) => {
    const time = item.at.toLocaleTimeString(localeTag(language), timeOptions);
    lines.push(`${index + 1}. [${time}] ${labels.statement(`**${item.speakerName}**`, item.text)}`);
  });
  return `${lines.join("\n")}\n`;
}
