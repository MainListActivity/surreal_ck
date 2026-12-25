import { env } from "../env";
import { migrateAllWorkspaces, type MigrateAllWorkspacesResult } from "./migration-runner";
import { getRootDatabaseSession } from "./root-connection";
import { withWorkspaceRetryLease } from "./startup-migration-lease";

const FIRST_DELAY_MS = 10 * 60_000;
const MAX_DELAY_MS = 60 * 60_000;

type Dependencies = {
  run?: () => Promise<MigrateAllWorkspacesResult | undefined>;
  schedule?: (callback: () => void, delay: number) => () => void;
};

const retryHeldWorkspaces = async () => {
  const system = await getRootDatabaseSession("_system", env.SURREAL_NS);
  const pending = await system.query("SELECT VALUE id FROM workspace WHERE upgrade_hold != NONE LIMIT 1;");
  if (!Array.isArray(pending) || !Array.isArray(pending[0])) throw new Error("Invalid upgrade hold response");
  if (pending[0].length === 0) return undefined;
  let result: MigrateAllWorkspacesResult | undefined;
  await withWorkspaceRetryLease(system, async () => { result = await migrateAllWorkspaces(undefined, { retryHeld: true }); });
  return result;
};

/** 定时重试已暂停升级的工作区：每 10 分钟一次，连续失败逐步放缓到 1 小时，成功或没有待处理时恢复。 */
export function startWorkspaceUpgradeRetry({
  run = retryHeldWorkspaces,
  schedule = (callback, delay) => { const timer = setTimeout(callback, delay); return () => clearTimeout(timer); },
}: Dependencies = {}) {
  let stopped = false;
  let delay = FIRST_DELAY_MS;
  let running: Promise<void> | undefined;
  let cancel = schedule(tick, delay);
  function tick() {
    running = (async () => {
      let failed = false;
      try {
        failed = ((await run())?.held.length ?? 0) > 0;
      } catch (cause) {
        failed = true;
        console.warn("[migration] workspace upgrade retry failed", { message: cause instanceof Error ? cause.message : String(cause) });
      }
      delay = failed ? Math.min(MAX_DELAY_MS, delay * 2) : FIRST_DELAY_MS;
      if (!stopped) cancel = schedule(tick, delay);
    })();
  }
  return {
    async stop() {
      stopped = true;
      cancel();
      await running;
    },
  };
}
