import { ClaimsPortalService } from "./service";

export function startAttachmentReconciliation(): { stop(): void } {
  const service = new ClaimsPortalService();
  let stopped = false, busy = false;
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try { await service.reconcileAttachmentWorkspaces(() => stopped); }
    catch { console.warn("[claims-portal] attachment scan deferred"); }
    finally { busy = false; }
  }
  void tick();
  const timer = setInterval(() => { void tick(); }, 5 * 60_000);
  timer.unref();
  return { stop() { stopped = true; clearInterval(timer); } };
}
