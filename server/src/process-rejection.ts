import type { OpsAlert } from "./ops-alert/ops-alert";

// Keep error chains and call sites local. Never serialize rejected objects or send
// database diagnostics to the alert channel.
function diagnostic(reason: unknown) {
  const chain: { name: string; message: string; frames?: string[] }[] = [];
  const seen = new Set<Error>();
  while (reason instanceof Error && !seen.has(reason)) {
    seen.add(reason);
    const message = reason.message
      .replace(/https?:\/\/\S+|bearer\s+\S+|[\w.+-]+@[\w.-]+|[\w-]{32,}/gi, "[redacted]")
      .replace(/(password|token|secret|authorization|api[_-]?key)["']?\s*[:=]\s*.*/gis, "[redacted]")
      .replace(/\b(?:SELECT|INSERT|UPSERT|UPDATE|DELETE|CREATE|DEFINE)\s+.*/gis, "[statement]");
    chain.push({ name: reason.name, message, frames: reason.stack?.split("\n").filter(line => /^\s*at /.test(line)) });
    reason = reason.cause;
  }
  return chain.length ? chain : [{ name: typeof reason, message: "non-Error rejection" }];
}

export function installRejectionGuard(notify: (alert: OpsAlert) => Promise<void>) {
  // The company sender deduplicates by this fixed key. The listener must
  // never reject, including when observability itself fails.
  process.on("unhandledRejection", (reason: unknown) => {
    try {
      console.error("[server] unhandledRejection", diagnostic(reason));
    } catch {
      console.error("[server] unhandledRejection (unreadable reason)");
    }
    void Promise.resolve().then(() => notify({
      key: "server:unhandled-rejection",
      severity: "critical",
      title: "后端出现未处理的异步错误，请立即核对进程日志和业务回执",
    })).catch(() => console.error("[server] rejection alert delivery failed"));
  });
}
