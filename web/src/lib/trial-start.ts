export type TrialStartRequest = Readonly<{
  name: string;
  slug: string;
  accountKey: string;
  key: string;
  offerRevision: string;
}>;

const RETRY_POLICY = { initialDelayMs: 3_000, maxDelayMs: 15_000, timeoutMs: 5 * 60_000 };

function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function startTrialWithRetry<T extends Response>(
  request: TrialStartRequest,
  post: (request: TrialStartRequest, signal: AbortSignal) => Promise<T>,
  onProgress: () => void,
  cancellation: AbortSignal,
  policy = RETRY_POLICY,
) {
  const deadline = AbortSignal.timeout(policy.timeoutMs);
  const signal = AbortSignal.any([cancellation, deadline]);
  let delay = policy.initialDelayMs;
  try {
    for (;;) {
      signal.throwIfAborted();
      const response = await post(request, signal);
      signal.throwIfAborted();
      if (response.ok) return { kind: "success" as const, response };

      const body: unknown = await response.json();
      const error = body && typeof body === "object" && "error" in body ? body.error : null;
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      const detail = error && typeof error === "object" && "message" in error ? String(error.message) : undefined;
      const details = error && typeof error === "object" && "details" in error ? error.details : null;
      const retryableConflict = (code === "trial-claim-conflict" || code === "workspace-provisioning-conflict")
        && details && typeof details === "object" && "retryable" in details && details.retryable === true;
      if (!(response.status === 409 && (code === "trial-provisioning" || retryableConflict))
        && !(response.status === 503 && code === "trial-start-timeout")) {
        return { kind: "error" as const, status: response.status, code, detail };
      }

      onProgress();
      await waitForRetry(delay, signal);
      delay = Math.min(delay * 2, policy.maxDelayMs);
    }
  } catch (error) {
    cancellation.throwIfAborted();
    if (deadline.aborted) return { kind: "timeout" as const };
    throw error;
  }
}
