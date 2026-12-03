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
  summary: string;
  topics: { title: string; points: string[]; refs: number[] }[];
  decisions: { content: string; status: "已决定" | "待确认"; decidedBy?: string | null; refs: number[] }[];
  actionItems: { task: string; owner: string | null; due: string | null; dueSaid?: string | null; refs: number[] }[];
  openQuestions: { content: string; refs: number[] }[];
  /** 参会各方的请求、主张、异议及是否得到回应；早期纪要没有此项。 */
  requests?: { party: string; content: string; status: "已回应" | "部分回应" | "未回应"; response: string | null; refs: number[] }[];
  /** 需人工核对的名称、金额、日期、发言人；早期纪要没有此项。 */
  checks?: { kind: MinutesCheckKind; content: string; refs: number[] }[];
  caveats: string[];
};
export type MinutesCheckKind = "名称" | "用语" | "金额" | "日期" | "发言人" | "其他";

/** 会议记录统一按北京时间展示，与纪要换算期限所用的会议日期一致。 */
export const MEETING_TIME_ZONE = "Asia/Shanghai";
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

export function defaultNoteTitle(kind: MeetingNoteKind, at: Date): string {
  const time = at.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: MEETING_TIME_ZONE });
  return `${kind === "roster" ? "债权人会议" : "私有大会"} ${time}`;
}

/** 建档（已存在则保留原标题与开始时间），并清除结束时间以便续记；返回记录里已有的参会人。 */
export async function openMeetingNote(conn: SurrealConn, input: {
  room: string; kind: MeetingNoteKind; title: string; startedAt: Date; participants: MeetingNoteParticipant[];
}): Promise<MeetingNoteParticipant[]> {
  const id = noteId(input.room);
  await conn.query(
    "INSERT IGNORE INTO meeting_note { id: $id, kind: $kind, host: fn::current_user(), title: $title, started_at: $at, participants: $participants }",
    { id, kind: input.kind, title: input.title.slice(0, 200), at: input.startedAt, participants: input.participants },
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
    speaker_name: segment.speaker.trim().slice(0, 200) || "未知发言人",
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
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** 请服务端生成（或重新生成）纪要；结果异步写回 meeting_note.minutes。 */
export async function requestMinutes(room: string): Promise<void> {
  const token = await refresh();
  if (!token) throw new MinutesRequestError(401, "请重新登录后再生成纪要");
  const response = await fetch(`${import.meta.env.VITE_API_BASE_URL ?? ""}/api/meeting/notes/${encodeURIComponent(room)}/minutes`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new MinutesRequestError(response.status, data?.error?.message ?? "会议纪要服务暂不可用");
  }
}

function clock(date: Date): string {
  return date.toLocaleTimeString("zh-CN", { hour12: false, timeZone: MEETING_TIME_ZONE });
}

/** 待办期限：换算日期标明「推算」并附原话，便于核对；早期纪要只有 due 文本。 */
export function dueLabel(item: { due: string | null; dueSaid?: string | null }): string {
  const iso = item.due?.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
  const date = iso ? `${Number(iso[1])}年${Number(iso[2])}月${Number(iso[3])}日` : item.due?.trim();
  const said = item.dueSaid?.trim();
  if (date && said && said !== item.due) {
    // 原话本身写明了同一个月日（如「12月15日前」）时不是推算，只附原话。
    const explicit = iso && new RegExp(`(^|\\D)${Number(iso[2])}\\s*月\\s*${Number(iso[3])}\\s*[日号]`, "u").test(said);
    // 按工作日推算的期限没扣法定节假日和调休，执行的人看的是这张表，要在表里直接提示。
    const workdays = !explicit && /工作日/u.test(said) ? "按周一至周五推算、未扣节假日，" : "";
    return `${date}（${explicit ? "" : workdays || "推算，"}原话「${said}」）`;
  }
  return date || said || "未明确";
}

function refs(list: number[]): string {
  return list.length ? `（依据发言 ${list.map((value) => `#${value}`).join("、")}）` : "";
}

/** 纪要 + 完整文字记录的 Markdown，用于下载存档。 */
export function meetingNoteMarkdown(note: MeetingNoteDetail, utterances: readonly MeetingUtterance[]): string {
  const lines = [`# ${note.title}`, ""];
  lines.push(`- 时间：${note.startedAt.toLocaleString("zh-CN", { hour12: false, timeZone: MEETING_TIME_ZONE })}（北京时间）`);
  if (note.participants.length) lines.push(`- 参会人：${note.participants.map((person) => person.name).join("、")}`);
  lines.push("", "> 本纪要由 AI 根据语音转写生成，仅供参考，请以会议录音录像和人工核对为准。", "");
  const minutes = note.minutes;
  if (minutes) {
    lines.push("## 会议概述", "", minutes.summary, "");
    if (minutes.checks?.length) {
      lines.push("## 需人工核对", "", ...minutes.checks.map((item) => `- 【${item.kind}】${item.content}${refs(item.refs)}`), "");
    }
    if (minutes.topics.length) {
      lines.push("## 议题与讨论", "");
      for (const topic of minutes.topics) {
        lines.push(`### ${topic.title}${refs(topic.refs)}`, "", ...topic.points.map((point) => `- ${point}`), "");
      }
    }
    if (minutes.decisions.length) {
      lines.push("## 决定事项", "", ...minutes.decisions.map((item) => `- 【${item.status}】${item.content}${item.decidedBy ? `（${item.decidedBy}）` : ""}${refs(item.refs)}`), "");
    }
    if (minutes.requests?.length) {
      lines.push("## 各方诉求与主张", "");
      for (const item of minutes.requests) {
        lines.push(`- **${item.party}**：${item.content}${refs(item.refs)}`, `  - ${item.status}${item.response ? `：${item.response}` : ""}`);
      }
      lines.push("");
    }
    if (minutes.actionItems.length) {
      lines.push("## 待办事项", "", "| 事项 | 负责人 | 期限 | 依据 |", "| --- | --- | --- | --- |");
      for (const item of minutes.actionItems) {
        const cell = (value: string) => value.replace(/\|/gu, "\\|").replace(/\n/gu, " ");
        lines.push(`| ${cell(item.task)} | ${cell(item.owner ?? "未明确")} | ${cell(dueLabel(item))} | ${item.refs.map((value) => `#${value}`).join(" ")} |`);
      }
      lines.push("");
    }
    if (minutes.openQuestions.length) {
      lines.push("## 待议问题", "", ...minutes.openQuestions.map((item) => `- ${item.content}${refs(item.refs)}`), "");
    }
    if (minutes.caveats.length) lines.push(minutes.checks?.length ? "## 其他提示" : "## 需人工核对", "", ...minutes.caveats.map((item) => `- ${item}`), "");
  }
  lines.push("## 发言记录", "");
  utterances.forEach((item, index) => lines.push(`${index + 1}. [${clock(item.at)}] **${item.speakerName}**：${item.text}`));
  return `${lines.join("\n")}\n`;
}
