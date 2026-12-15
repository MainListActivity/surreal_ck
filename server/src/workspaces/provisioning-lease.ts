import { AtomicConflictTimeout } from "../db/atomic-conflict-retry";

export const PROVISIONING_LEASE_TTL_MS = 50_000;
export const PROVISIONING_LEASE_TTL_SQL = "50s";
export const PROVISIONING_HEARTBEAT_MS = 10_000;
export const PROVISIONING_RECOVERY_SWEEP_MS = 5_000;

export function serializeProvisioningQueries() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.catch(() => undefined);
    return result;
  };
}

export class ProvisioningLeaseLost extends AtomicConflictTimeout {
  constructor() {
    super();
    this.message = "provisioning lease renewal could not be confirmed";
  }
}

export function startProvisioningHeartbeat(
  renew: (signal: AbortSignal) => Promise<boolean>,
  lose: (error: ProvisioningLeaseLost) => void,
  cadence = PROVISIONING_HEARTBEAT_MS,
  timeout = cadence,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const tick = async () => {
    if (controller.signal.aborted) return;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    const onAbort = () => {
      if (!controller.signal.aborted) lose(new ProvisioningLeaseLost());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (!await renew(signal)) throw new ProvisioningLeaseLost();
      signal.throwIfAborted();
      if (!controller.signal.aborted) timer = setTimeout(() => { void tick(); }, cadence);
    } catch {
      if (!signal.aborted) lose(new ProvisioningLeaseLost());
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
  timer = setTimeout(() => { void tick(); }, cadence);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
