import { waitUntilVisible } from "./idle-refresh";
import type { TrialJobAccepted, TrialJobProgress, TrialJobResult, TrialJobStatus } from "@surreal-ck/shared/pro-trial-job";

const retryPolicy = { initialDelayMs: 1_000, maxDelayMs: 30_000, timeoutMs: 12 * 60_000 };

type Failure = { kind: "error"; status: number; code: string; detail?: string };
type Outcome = Failure | { kind: "success"; result: TrialJobResult } | { kind: "timeout" };

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done();
    else signal.addEventListener("abort", done, { once: true });
  });
}

async function httpFailure(response: Response): Promise<Failure> {
  const body: unknown = await response.json().catch(() => null);
  const error = body && typeof body === "object" && "error" in body ? body.error : null;
  return {
    kind: "error",
    status: response.status,
    code: error && typeof error === "object" && "code" in error ? String(error.code) : "",
    detail: error && typeof error === "object" && "message" in error ? String(error.message) : undefined,
  };
}

export async function followTrialJob(options: {
  jobId: string | null;
  post: (signal: AbortSignal) => Promise<Response>;
  get: (id: string, signal: AbortSignal) => Promise<Response>;
  accepted: (id: string) => void;
  progress: (value: TrialJobProgress | "queued", wait?: Extract<TrialJobStatus, { state: "queued" }>["wait"]) => void;
  cancellation: AbortSignal;
}, policy = retryPolicy, wait = pause): Promise<Outcome> {
  const deadline = AbortSignal.timeout(policy.timeoutMs);
  const signal = AbortSignal.any([options.cancellation, deadline]);
  let id = options.jobId;
  let delay = policy.initialDelayMs;
  let earlyReads = 0;
  let finalReads = 0;
  try {
    signal.throwIfAborted();
    if (!id) {
      const response = await options.post(signal);
      signal.throwIfAborted();
      if (!response.ok) return await httpFailure(response);
      if (response.status === 200) return { kind: "success", result: await response.json() as TrialJobResult };
      const accepted = await response.json() as TrialJobAccepted;
      if (response.status !== 202 || !/^[a-f0-9]{64}$/.test(accepted.jobId)) throw new Error("invalid trial job response");
      id = accepted.jobId;
      options.accepted(id);
      options.progress("queued");
    }
    for (;;) {
      await waitUntilVisible(signal);
      signal.throwIfAborted();
      const response = await options.get(id, signal);
      signal.throwIfAborted();
      let finalStage = false;
      if (response.ok) {
        const job = await response.json() as TrialJobStatus;
        if (job.state === "succeeded") return { kind: "success", result: job.result };
        if (job.state === "failed") return { kind: "error", status: job.error.status, code: job.error.code, detail: job.error.message };
        delay = policy.initialDelayMs;
        if (job.state === "queued") options.progress("queued", job.wait);
        else {
          options.progress(job.progress);
          finalStage = ["members", "entitlements", "activation"].includes(job.progress.stage);
        }
      } else if (response.status < 500) {
        return await httpFailure(response);
      }
      // 临近激活时最多再快速跟进四次，冷建库和失败退避不加压。
      const quick = response.ok && (earlyReads++ < 2 || (finalStage && finalReads++ < 4));
      await wait(quick ? Math.min(300, delay) : delay, signal);
      if (!response.ok) delay = Math.min(delay * 2, policy.maxDelayMs);
    }
  } catch (error) {
    options.cancellation.throwIfAborted();
    if (deadline.aborted) return { kind: "timeout" };
    throw error;
  }
}
