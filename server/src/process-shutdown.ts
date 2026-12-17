import { writeSync } from "node:fs";

// Give systemd (30s) room to observe an explicit failure, not a SIGKILL.
export const SHUTDOWN_BUDGET_MS = 23_000;
/** Reserve the runtime's separate abort grace and time for later resource closes. */
export function employeeDrainBudget(elapsedMs: number, configuredMs: number, abortGraceMs: number): number {
  return Math.max(1, Math.floor(Math.min(configuredMs, SHUTDOWN_BUDGET_MS - elapsedMs - abortGraceMs - 4_000)));
}

export type ShutdownStage = "start" | "http-drain" | "http-force" | "workers" | "license" | "meeting-gc" | "leases" | "employees" | "publisher" | "projection" | "probe" | "root";
export function installShutdown(shutdown: (signal: string, stage: (name: ShutdownStage) => void) => Promise<void>,
  budgetMs = SHUTDOWN_BUDGET_MS): void {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    let stage: ShutdownStage = "start";
    const failed = (reason: "deadline" | "error") => {
      // Synchronous fixed vocabulary; no dropped diagnostics or dependency payload on process.exit.
      try { writeSync(2, `[server] shutdown failed stage=${stage} reason=${reason}\n`); }
      finally { process.exit(1); }
    };
    const deadline = setTimeout(() => failed("deadline"), budgetMs);
    Promise.resolve().then(() => shutdown(signal, (name) => { stage = name; })).then(() => {
      clearTimeout(deadline);
      process.exit(0);
    }, () => { clearTimeout(deadline); failed("error"); });
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
