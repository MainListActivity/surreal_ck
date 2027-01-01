export type TrialJobProgress =
  | { stage: "queued"; waitSeconds?: number }
  | { stage: "quota" | "members" | "entitlements" | "activation" }
  | { stage: "templates"; completed: number; total: number; remainingSeconds?: number };

export type TrialJobAccepted = { jobId: string };

export type TrialJobResult = { slug: string; startedAt: string; endsAt: string; state: "active" };

export type TrialJobStatus =
  | { state: "queued"; wait?: { minSeconds: number; maxSeconds: number } }
  | { state: "running"; progress: TrialJobProgress }
  | { state: "succeeded"; result: TrialJobResult }
  | { state: "failed"; error: { status: number; code: string; message: string; retryable: boolean } };
