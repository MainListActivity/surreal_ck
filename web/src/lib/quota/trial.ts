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

export async function loadTrialReminder(slug: string, signal: AbortSignal) {
  const response = await api.api.workspaces[":slug"]["pro-trial"].reminder.$get({ param: { slug } }, { init: { signal, cache: "no-store" } });
  if (!response.ok) throw new Error("trial-reminder-unavailable");
  return response.json();
}

export async function canUpgradeWorkspace(slug: string, signal: AbortSignal): Promise<boolean> {
  const response = await api.api.workspaces[":slug"].billing.checkout.$get({ param: { slug } }, { init: { signal, cache: "no-store" } });
  return response.ok && (await response.json()).available === true;
}
