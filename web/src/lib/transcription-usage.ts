import { api } from "./api";

export type TranscriptionUsage = { usedHours: number; totalHours: number; exhausted: boolean; unentitled?: boolean };

export async function loadTranscriptionUsage(slug: string, signal: AbortSignal): Promise<TranscriptionUsage | null> {
  const response = await api.api.workspaces[":slug"]["transcription-usage"].$get({ param: { slug } }, { init: { signal } });
  if (!response.ok) throw new Error("无法读取转录额度");
  return (await response.json()).usage;
}
