export type TrialJobProgress =
  | { stage: "quota" | "queued" | "members" | "entitlements" | "activation" }
  | { stage: "templates"; completed: number; total: number; remainingSeconds?: number };

export type TrialJobAccepted = { jobId: string };

export type TrialJobResult = { slug: string; startedAt: string; endsAt: string; state: "active" };

export type TrialJobStatus =
  | { state: "queued" }
  | { state: "running"; progress: TrialJobProgress }
  | { state: "succeeded"; result: TrialJobResult }
  | { state: "failed"; error: { status: number; code: string; message: string; retryable: boolean } };
