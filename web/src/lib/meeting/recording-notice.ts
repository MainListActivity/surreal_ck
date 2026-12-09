export type RecordingNotice = "active" | "stopped" | "interrupted";

/** 只解释 SFU 房间元数据中的已知状态，不显示或执行任意消息内容。 */
export function recordingNotice(metadata: string | undefined): RecordingNotice | undefined {
  if (!metadata) return;
  try {
    const value: unknown = JSON.parse(metadata);
    if (typeof value !== "object" || value === null || !("recording" in value)) return;
    const state = value.recording;
    return state === "active" || state === "stopped" || state === "interrupted" ? state : undefined;
  } catch { return undefined; }
}
