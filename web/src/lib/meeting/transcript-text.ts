import type { MeetingTranscriptSegment } from "./sfu";

/** 下载用的纯文本文字记录：每段一行「时间 发言人：内容」，附 AI 生成说明。 */
export function transcriptToText(segments: readonly MeetingTranscriptSegment[]): string {
  const lines = segments.map((segment) => {
    const time = new Date(segment.at).toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
    return `[${time}] ${segment.speaker}：${segment.text}`;
  });
  return ["会议实时转写文字记录（AI 生成，仅供参考，以会议录音录像为准）", "", ...lines, ""].join("\n");
}
