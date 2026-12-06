import { localeTag, type Locale } from "../i18n/locale";
import { meetingZh } from "../i18n/meeting.zh";
import { MEETING_TIME_ZONE } from "./meeting-notes";
import type { MeetingTranscriptSegment } from "./sfu";

/** 下载用的纯文本文字记录：每段一行「时间 发言人：内容」，附 AI 生成说明。 */
export function transcriptToText(segments: readonly MeetingTranscriptSegment[], language: Locale = "zh", copy = meetingZh.notesExport): string {
  const lines = segments.map((segment) => {
    const time = new Date(segment.at).toLocaleTimeString(localeTag(language), { hour12: false, timeZone: MEETING_TIME_ZONE });
    return `[${time}] ${copy.statement(segment.speaker, segment.text)}`;
  });
  return [copy.transcriptDisclaimer, "", ...lines, ""].join("\n");
}
