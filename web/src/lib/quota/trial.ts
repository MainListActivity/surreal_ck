import { api } from "../api";

export type TrialStatus = {
  state: string;
  remainingSeconds: number;
  endsAt: string;
  allowance: number;
  collections: { key: string; label: string }[];
  reminder: boolean;
  retention: string;
  fixture: boolean;
};

export async function loadTrialStatus(slug: string, signal: AbortSignal): Promise<TrialStatus | null> {
  const response = await api.api.workspaces[":slug"]["pro-trial"].$get({ param: { slug } }, { init: { signal } });
  if (!response.ok) throw new Error("trial-status-unavailable");
  return response.json();
}
