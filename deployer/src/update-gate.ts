import { readFileSync } from "node:fs";

/** 跨进程的短时栅栏由主机 root 创建，在重启和回滚期间也阻止新工作。 */
export function createDeliveryUpdateGate(marker: string, hasActiveLease: () => Promise<boolean>) {
  let active = 0;
  const deadline = () => {
    try {
      const expiry = readFileSync(marker, "utf8").trim();
      return /^\d{13}$/u.test(expiry) ? Number(expiry) : Infinity;
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "ENOENT" ? 0 : Infinity;
    }
  };
  return {
    async run<T>(work: () => Promise<T>, paused: T): Promise<T> {
      if (deadline() > Date.now()) return paused;
      active++;
      try {
        return await work();
      } finally {
        active--;
      }
    },
    async ready(): Promise<boolean> {
      const expiry = deadline();
      if (active || !Number.isFinite(expiry) || expiry <= Date.now()) return false;
      const leased = await hasActiveLease().catch(() => true);
      return !leased && !active && expiry > Date.now() && expiry === deadline();
    },
  };
}
